#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { loadEnv, PROJECT_ROOT, parseEnv } = require('../src/env');

// Configuration lives in `<project>/.env` — no `--env-file` / CLI flags needed.
loadEnv();

const { createRelayServer } = require('../src/relay-server');
const { CookieStore } = require('../src/cookie-store');
const cookieBackup = require('../src/cookie-backup');

function isLoopbackUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1';
  } catch {
    return false;
  }
}

async function isProofServerReady(baseUrl) {
  try {
    const res = await fetch(`${String(baseUrl).replace(/\/+$/, '')}/v1/pool/summary`, {
      signal: AbortSignal.timeout(1500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function ensureLocalProofServer() {
  if (process.env.AUTO_START_PROOF === '0') return null;

  const proofDir = path.resolve(PROJECT_ROOT, '..', '3-waa-proof-server');
  const proofEntry = path.join(proofDir, 'bin', 'start-proof-server.js');
  if (!fs.existsSync(proofEntry)) {
    throw new Error(`未找到本地签名服务入口: ${proofEntry}`);
  }

  let parsedProofEnv = {};
  const proofEnvFile = path.join(proofDir, '.env');
  if (fs.existsSync(proofEnvFile)) {
    try {
      parsedProofEnv = parseEnv(fs.readFileSync(proofEnvFile, 'utf8'));
    } catch {}
  }

  // 彻底走本地 3-waa-proof-server（忽略旧版 .env 中残留的 PROOF_SERVER_URL）
  delete process.env.PROOF_SERVER_URL;
  const localHost = process.env.PROOF_HOST || parsedProofEnv.PROOF_HOST || '127.0.0.1';
  const localPort = process.env.PROOF_PORT || parsedProofEnv.PROOF_PORT || '18801';
  const connectHost = localHost === '0.0.0.0' ? '127.0.0.1' : localHost;
  const localUrl = `http://${connectHost}:${localPort}`;

  if (await isProofServerReady(localUrl)) {
    return null;
  }

  const childEnv = {
    ...parsedProofEnv,
    ...process.env,
    PROOF_HOST: localHost,
    PROOF_PORT: String(localPort),
  };

  let currentChild = null;
  let stopping = false;
  let restarts = 0;
  const RESTART_DELAY_MS = 1500;
  const MAX_RESTARTS = 100; // generous cap to avoid infinite hot loop on fatal config error

  const spawnProof = () => {
    console.log(`[Relay Gateway] 启动本地 WAA 签名服务 (${localUrl})...`);
    const child = spawn(process.execPath, [proofEntry], {
      cwd: proofDir,
      env: childEnv,
      stdio: 'inherit',
    });
    currentChild = child;

    // 关键守护：签名服务子进程崩溃/退出后自动重新拉起，
    // 避免免费层内存抖动导致进程死亡后网关永久 fetch failed。
    child.on('exit', (code, signal) => {
      if (stopping) return;
      if (child !== currentChild) return; // stale child, already replaced
      restarts += 1;
      if (restarts > MAX_RESTARTS) {
        console.error('[Relay Gateway] 签名服务重启次数超过上限，停止自动重启');
        return;
      }
      console.warn(
        `[Relay Gateway] 签名服务意外退出 (code=${code}, signal=${signal})，${RESTART_DELAY_MS}ms 后自动重启 (第 ${restarts} 次)`
      );
      setTimeout(() => {
        if (!stopping) spawnProof();
      }, RESTART_DELAY_MS);
    });
    child.on('error', (err) => {
      console.error('[Relay Gateway] 签名服务 spawn 失败:', err && err.message);
    });
    return child;
  };

  const stopChild = () => {
    stopping = true;
    const c = currentChild;
    if (c && !c.killed) {
      try {
        c.kill('SIGTERM');
      } catch {}
    }
  };
  process.once('SIGINT', stopChild);
  process.once('SIGTERM', stopChild);
  process.once('exit', stopChild);

  const child = spawnProof();

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null && !stopping) {
      throw new Error(`本地 WAA 签名服务提前退出 (exitCode=${child.exitCode})`);
    }
    if (await isProofServerReady(localUrl)) {
      return child;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  console.warn('[Relay Gateway] 本地 WAA 签名服务启动等待超时，继续启动网关');
  return child;
}

/** Restore cookies from cloud backup before the relay store loads from disk. */
async function restoreCookieBackupIfNeeded() {
  if (!cookieBackup.enabled() || !process.env.COOKIES_DIR) return;
  const dir = path.resolve(PROJECT_ROOT, process.env.COOKIES_DIR);
  const tmpStore = new CookieStore(dir);
  // Only restore when local disk is empty (fresh Render instance).
  if (tmpStore.count() > 0) {
    console.log(`[Relay Gateway] 本地 Cookie 已存在 (${tmpStore.count()} 个)，跳过云恢复`);
    return;
  }
  console.log('[Relay Gateway] 本地 Cookie 为空，尝试从云端备份恢复...');
  const restored = await cookieBackup.restoreToStore(tmpStore);
  if (restored > 0) {
    console.log(`[Relay Gateway] 云端恢复完成: ${restored} 个账号`);
  } else {
    console.log('[Relay Gateway] 云端暂无备份可恢复（首次运行或备份为空）');
  }
}

async function main() {
  await ensureLocalProofServer();
  await restoreCookieBackupIfNeeded();

  const srv = createRelayServer();
  const info = await srv.listen();
  const apiKey = process.env.RELAY_API_KEY || 'sk-waa-local-relay-key';
  const cookiesDir = srv.relayClient.accountStore.storageDir;

  console.log(`[Relay Gateway] Dashboard:   ${info.url}/`);
  console.log(`[Relay Gateway] OpenAI Base: ${info.url}/v1`);
  console.log(`[Relay Gateway] API Key:     ${apiKey}`);
  console.log(`[Relay Gateway] Proof Srv:   ${srv.relayClient.proofServerUrl}`);
  console.log(`[Relay Gateway] Cookie Dir:  ${cookiesDir || '(memory only)'}`);
  console.log(`[Relay Gateway] Config:      ${PROJECT_ROOT}/.env`);
}

main().catch((err) => {
  console.error('[Relay Gateway] Fatal error:', err);
  process.exit(1);
});
