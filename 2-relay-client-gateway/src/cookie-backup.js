'use strict';

/**
 * Cloud Cookie Backup via GitHub Secret Gist
 *
 * Why: Render free-tier web services have NO persistent disk. Every restart /
 * deploy wipes the local `cookies/` directory. This module mirrors every
 * credential to a private Gist so a fresh instance can restore automatically.
 *
 * Design principles:
 *   - Pure Node built-ins (`fetch`), zero new npm dependencies.
 *   - Best-effort only: any failure is logged and swallowed, never breaking
 *     the relay's primary local-storage flow.
 *   - Token / Gist id come ONLY from environment variables, never hardcoded.
 *
 * Env vars:
 *   COOKIE_BACKUP_GIST_ID    Gist id to use for backup
 *   COOKIE_BACKUP_TOKEN      GitHub PAT with `gist` scope
 *   COOKIE_BACKUP_ENABLED    '0' disables backup/restore (default enabled when configured)
 */

const GIST_FILE = 'waa-cookie-backup.json';
const GIST_API = 'https://api.github.com/gists';

function enabled() {
  return (
    String(process.env.COOKIE_BACKUP_ENABLED ?? '1').trim() !== '0' &&
    !!process.env.COOKIE_BACKUP_GIST_ID &&
    !!process.env.COOKIE_BACKUP_TOKEN
  );
}

function gistUrl() {
  return `${GIST_API}/${encodeURIComponent(process.env.COOKIE_BACKUP_GIST_ID)}`;
}

function authHeaders(extra = {}) {
  return {
    Authorization: `Bearer ${process.env.COOKIE_BACKUP_TOKEN}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'waa-relay-cookie-backup',
    ...extra,
  };
}

/**
 * Read the backup payload from the Gist.
 * @returns {Promise<{version:number, updatedAt:number, accounts:Array}>|null}
 */
async function fetchBackup() {
  if (!enabled()) return null;
  try {
    const res = await fetch(gistUrl(), {
      headers: authHeaders(),
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) {
      console.warn(`[cookie-backup] 读取 Gist 失败 HTTP ${res.status}`);
      return null;
    }
    const meta = await res.json();
    const file = meta.files && meta.files[GIST_FILE];
    if (!file || !file.raw_url) {
      console.warn('[cookie-backup] Gist 中未找到备份文件');
      return null;
    }
    const rawRes = await fetch(file.raw_url, {
      headers: authHeaders(),
      signal: AbortSignal.timeout(12000),
      cache: 'no-store',
    });
    if (!rawRes.ok) {
      console.warn(`[cookie-backup] 读取备份内容失败 HTTP ${rawRes.status}`);
      return null;
    }
    const payload = await rawRes.json();
    if (!payload || !Array.isArray(payload.accounts)) {
      console.warn('[cookie-backup] 备份格式无效');
      return null;
    }
    return payload;
  } catch (err) {
    console.warn(`[cookie-backup] fetchBackup 异常: ${err.message}`);
    return null;
  }
}

/**
 * Write a full backup payload to the Gist.
 * @param {{version:number, updatedAt:number, accounts:Array}} payload
 */
async function writeBackup(payload) {
  if (!enabled()) return false;
  try {
    const res = await fetch(gistUrl(), {
      method: 'PATCH',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        description: 'WAA relay cookie backup (auto) - DO NOT DELETE',
        files: { [GIST_FILE]: { content: JSON.stringify(payload) } },
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      console.warn(`[cookie-backup] 写入 Gist 失败 HTTP ${res.status}`);
      return false;
    }
    console.log(`[cookie-backup] 已备份 ${payload.accounts.length} 个账号到 Gist`);
    return true;
  } catch (err) {
    console.warn(`[cookie-backup] writeBackup 异常: ${err.message}`);
    return false;
  }
}

/**
 * Snapshot a CookieStore's local files into a backup payload and push it.
 * @param {import('./cookie-store').CookieStore} cookieStore
 */
async function backupFromStore(cookieStore) {
  if (!enabled() || !cookieStore) return false;
  try {
    const files = cookieStore.list();
    const accounts = files.map(({ data }) => ({
      accountId: data.accountId,
      authUser: data.authUser,
      email: data.email,
      gaiaId: data.gaiaId,
      sessionDead: Boolean(data.sessionDead),
      overwrittenAt: data.overwrittenAt,
      g1Tier: data.g1Tier,
      source: data.source,
      addedAt: data.addedAt,
      updatedAt: data.updatedAt,
      lastRotatedAt: data.lastRotatedAt,
      status: data.status,
      lastError: data.lastError,
      expiredAt: data.expiredAt,
      requestsCount: data.requestsCount,
      dailyBucket: data.dailyBucket,
      dailyModelCounts: data.dailyModelCounts,
      disabled: Boolean(data.disabled),
      cookies: data.cookies,
    }));
    return await writeBackup({ version: 1, updatedAt: Date.now(), accounts });
  } catch (err) {
    console.warn(`[cookie-backup] backupFromStore 异常: ${err.message}`);
    return false;
  }
}

/**
 * Restore credentials from the Gist into a local CookieStore (if present).
 * Only writes files that don't already exist locally, so live credentials win.
 * @param {import('./cookie-store').CookieStore} cookieStore
 * @returns {Promise<number>} number of accounts restored
 */
async function restoreToStore(cookieStore) {
  if (!enabled() || !cookieStore) return 0;
  const payload = await fetchBackup();
  if (!payload) return 0;
  try {
    const existing = new Set(cookieStore.list().map(({ data }) => data.accountId));
    let restored = 0;
    for (const data of payload.accounts) {
      if (!data || !data.cookies || !data.accountId) continue;
      if (existing.has(data.accountId)) continue;
      cookieStore.save({
        accountId: data.accountId,
        authUser: data.authUser ?? 0,
        email: data.email,
        gaiaId: data.gaiaId,
        sessionDead: data.sessionDead,
        overwrittenAt: data.overwrittenAt,
        g1Tier: data.g1Tier,
        source: data.source || 'cloud-backup',
        addedAt: data.addedAt,
        updatedAt: data.updatedAt,
        lastRotatedAt: data.lastRotatedAt,
        status: data.status,
        lastError: data.lastError,
        expiredAt: data.expiredAt,
        requestsCount: data.requestsCount,
        dailyBucket: data.dailyBucket,
        dailyModelCounts: data.dailyModelCounts,
        disabled: data.disabled,
        cookies: data.cookies,
      });
      restored += 1;
    }
    if (restored > 0) {
      console.log(`[cookie-backup] 从 Gist 恢复 ${restored} 个账号到本地`);
    }
    return restored;
  } catch (err) {
    console.warn(`[cookie-backup] restoreToStore 异常: ${err.message}`);
    return 0;
  }
}

module.exports = {
  enabled,
  fetchBackup,
  writeBackup,
  backupFromStore,
  restoreToStore,
};
