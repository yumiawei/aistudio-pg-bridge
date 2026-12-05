// ==UserScript==
// @name         AI Studio WAA Cookie & User Grabber
// @namespace    https://aistudio.google.com/
// @version      1.6.0
// @description  抓取 HttpOnly Cookie，自动/一键续期到多个 Render 云端（自动探测全部登录账号）+ 本地中转端
// @match        https://aistudio.google.com/*
// @match        https://accounts.google.com/*
// @connect      127.0.0.1
// @connect      localhost
// @connect      alkalimakersuite-pa.clients6.google.com
// @connect      accounts.google.com
// @connect      *.onrender.com
// @grant        GM_cookie
// @grant        GM_setClipboard
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @run-at       document-start
// ==/UserScript==

(function () {
  'use strict';

  const DEFAULT_LOCAL_RELAY = 'http://127.0.0.1:18802';
  // 多个 Render 云端：一次抓 Cookie 同时续期到所有目标
  const CLOUD_RELAYS = [
    'https://aistudio-pg-bridge-l3q4.onrender.com',
    'https://aistudio-pg-bridge-7xv7.onrender.com',
  ];
  const DEFAULT_CLOUD_KEY = 'sk-waa-local-relay-key';
  const CLOUD_KEY_LS = 'waa_cloud_key';
  function getCloudKey() {
    try { return localStorage.getItem(CLOUD_KEY_LS) || DEFAULT_CLOUD_KEY; } catch { return DEFAULT_CLOUD_KEY; }
  }

  // ===== 自动续期配置 =====
  const AUTO_RENEW_LS = 'waa_auto_renew_enabled';       // 开关：'1' 开 / '0' 关
  const AUTO_RENEW_LAST_LS = 'waa_auto_renew_last_ts';  // 上次成功续期时间戳
  const AUTO_RENEW_INTERVAL_LS = 'waa_auto_renew_interval_ms'; // 续期间隔（毫秒）
  const DEFAULT_AUTO_RENEW_INTERVAL = 30 * 60 * 1000;   // 默认 30 分钟
  function isAutoRenewEnabled() {
    try { return localStorage.getItem(AUTO_RENEW_LS) !== '0'; } catch { return true; }
  }
  function getAutoRenewInterval() {
    try {
      const v = Number(localStorage.getItem(AUTO_RENEW_INTERVAL_LS));
      return Number.isFinite(v) && v >= 60 * 1000 ? v : DEFAULT_AUTO_RENEW_INTERVAL;
    } catch { return DEFAULT_AUTO_RENEW_INTERVAL; }
  }
  function getLastRenewTs() {
    try { return Number(localStorage.getItem(AUTO_RENEW_LAST_LS)) || 0; } catch { return 0; }
  }
  const AISTUDIO_ORIGIN = 'https://aistudio.google.com';
  const BENEFIT_TIER_URL =
    'https://alkalimakersuite-pa.clients6.google.com/$rpc/google.internal.alkali.applications.makersuite.v1.MakerSuiteService/GetAiStudioBenefitTier';
  const DEFAULT_AISTUDIO_KEY = ['AIzaSyB5A', 'baa22215c26f', 'B878F596c003', 'b06f2c'].join('');

  const ACCOUNT_HOST_ONLY = new Set([
    'LSID',
    '__Host-1PLSID',
    '__Host-3PLSID',
    '__Host-GAPS',
    'ACCOUNT_CHOOSER',
  ]);

  const WHITELIST = new Set([
    'SID',
    'HSID',
    'SSID',
    'APISID',
    'SAPISID',
    '__Secure-1PSID',
    '__Secure-3PSID',
    '__Secure-1PAPISID',
    '__Secure-3PAPISID',
    '__Secure-1PSIDTS',
    '__Secure-3PSIDTS',
    'SIDCC',
    '__Secure-1PSIDCC',
    '__Secure-3PSIDCC',
    'NID',
    'LSID',
    '__Host-1PLSID',
    '__Host-3PLSID',
    '__Host-GAPS',
    'ACCOUNT_CHOOSER',
  ]);

  const capturedMeta = {
    authUser: null,
    g1Tier: null,
  };

  // Hook XMLHttpRequest to capture X-Goog-AuthUser, X-AIStudio-G1-Tier & GetAiStudioBenefitTier response
  try {
    const win = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
    const origOpen = win.XMLHttpRequest.prototype.open;
    const origSetHeader = win.XMLHttpRequest.prototype.setRequestHeader;
    win.XMLHttpRequest.prototype.open = function (method, url) {
      try {
        if (String(url || '').includes('GetAiStudioBenefitTier')) {
          this.addEventListener('load', function () {
            try {
              const data = JSON.parse(this.responseText);
              const code = Array.isArray(data) ? data[0] : 0;
              if (code === 1) capturedMeta.g1Tier = 'TIER1';
              else if (code === 2) capturedMeta.g1Tier = 'TIER2';
              else if (code === 3) capturedMeta.g1Tier = 'TIER0';
            } catch {}
          });
        }
      } catch {}
      return origOpen.apply(this, arguments);
    };
    win.XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
      try {
        const lower = String(name || '').toLowerCase();
        if (lower === 'x-goog-authuser' && value !== undefined) {
          capturedMeta.authUser = Number(value);
        } else if (lower === 'x-aistudio-g1-tier' && value) {
          capturedMeta.g1Tier = String(value);
        }
      } catch {}
      return origSetHeader.apply(this, arguments);
    };
  } catch {}

  function detectUserMetaFromPage() {
    let authUser = capturedMeta.authUser;
    if (authUser === null || Number.isNaN(authUser)) {
      const uMatch =
        location.pathname.match(/\/u\/(\d+)(?:\/|$)/) ||
        location.search.match(/[?&]authuser=(\d+)/i);
      authUser = uMatch ? Number(uMatch[1]) : 0;
    }

    let tier = capturedMeta.g1Tier;
    if (!tier && location.hostname === 'aistudio.google.com') {
      try {
        const bodyText = document.body ? document.body.innerText : '';
        if (/\bULTRA\b/i.test(bodyText)) tier = 'TIER2';
        else if (/\bPRO\b/.test(bodyText)) tier = 'TIER1';
      } catch {}
    }

    return {
      authUser,
      g1Tier: tier || null,
    };
  }

  async function sha1Hex(str) {
    const buf = new TextEncoder().encode(str);
    const digest = await crypto.subtle.digest('SHA-1', buf);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }

  async function buildAuthorizationHeader(cookieMap, origin = AISTUDIO_ORIGIN) {
    const sapisid =
      cookieMap.get('SAPISID') || cookieMap.get('__Secure-3PAPISID') || cookieMap.get('APISID');
    if (!sapisid) return '';
    const ts = Math.floor(Date.now() / 1000);
    const parts = [`SAPISIDHASH ${ts}_${await sha1Hex(`${ts} ${sapisid} ${origin}`)}`];
    const one = cookieMap.get('__Secure-1PAPISID');
    if (one) parts.push(`SAPISID1PHASH ${ts}_${await sha1Hex(`${ts} ${one} ${origin}`)}`);
    const three = cookieMap.get('__Secure-3PAPISID');
    if (three && three !== sapisid) {
      parts.push(`SAPISID3PHASH ${ts}_${await sha1Hex(`${ts} ${three} ${origin}`)}`);
    }
    return parts.join(' ');
  }

  function probeBenefitTierOnce(cookieMap, authUser) {
    return new Promise(async (resolve) => {
      if (typeof GM_xmlhttpRequest !== 'function') {
        return resolve({ ok: false, status: 0, g1Tier: null });
      }
      try {
        const win = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
        const apiKey =
          (win && win.WIZ_global_data && win.WIZ_global_data.PeqOQb) || DEFAULT_AISTUDIO_KEY;
        const authHeader = await buildAuthorizationHeader(cookieMap, AISTUDIO_ORIGIN);
        const rpcCookies = Array.from(cookieMap.entries())
          .filter(([k]) => !ACCOUNT_HOST_ONLY.has(k))
          .map(([k, v]) => `${k}=${v}`)
          .join('; ');

        GM_xmlhttpRequest({
          method: 'POST',
          url: BENEFIT_TIER_URL,
          timeout: 4000,
          headers: {
            'Content-Type': 'application/json+protobuf',
            'X-User-Agent': 'grpc-web-javascript/0.1',
            'X-Goog-Api-Key': apiKey,
            'X-Goog-AuthUser': String(authUser ?? 0),
            Authorization: authHeader,
            Cookie: rpcCookies,
            Origin: AISTUDIO_ORIGIN,
            Referer: `${AISTUDIO_ORIGIN}/`,
          },
          data: '[]',
          onload: (res) => {
            if (res.status === 200) {
              try {
                const arr = JSON.parse(res.responseText);
                const code = Array.isArray(arr) ? arr[0] : 0;
                const g1Tier = code === 1 ? 'TIER1' : code === 2 ? 'TIER2' : 'TIER0';
                return resolve({ ok: true, status: 200, g1Tier });
              } catch {}
            }
            resolve({ ok: false, status: res.status || 0, g1Tier: null });
          },
          onerror: () => resolve({ ok: false, status: 0, g1Tier: null }),
          ontimeout: () => resolve({ ok: false, status: 0, g1Tier: null }),
        });
      } catch {
        resolve({ ok: false, status: 0, g1Tier: null });
      }
    });
  }

  /**
   * Actively verify `authUser` and `g1Tier` against `GetAiStudioBenefitTier`
   * so the exported JSON always carries the exact `TIER0`/`TIER1`/`TIER2` and
   * a valid `authUser` (falling back to `0` if a stale `/u/N` index returns 401).
   */
  async function verifyUserAndTier(cookieMap, initialMeta) {
    let authUser = Number(initialMeta.authUser ?? 0);
    let g1Tier = initialMeta.g1Tier || null;

    const first = await probeBenefitTierOnce(cookieMap, authUser);
    if (first.ok && first.g1Tier) {
      capturedMeta.authUser = authUser;
      capturedMeta.g1Tier = first.g1Tier;
      return { authUser, g1Tier: first.g1Tier, verified: true };
    }

    // If non-zero authUser returned 401, probe authUser = 0 automatically
    if (first.status === 401 && authUser !== 0) {
      const zeroProbe = await probeBenefitTierOnce(cookieMap, 0);
      if (zeroProbe.ok && zeroProbe.g1Tier) {
        authUser = 0;
        capturedMeta.authUser = 0;
        capturedMeta.g1Tier = zeroProbe.g1Tier;
        return { authUser: 0, g1Tier: zeroProbe.g1Tier, verified: true };
      }
    }

    return {
      authUser,
      g1Tier: g1Tier || 'TIER0',
      verified: false,
    };
  }

  function listCookiesByUrl(url) {
    return new Promise((resolve) => {
      if (typeof GM_cookie === 'undefined' || typeof GM_cookie.list !== 'function') {
        return resolve({ error: 'GM_cookie.list is not available', cookies: [] });
      }
      GM_cookie.list({ url }, (cookies, error) => {
        if (error) {
          resolve({ error: String(error), cookies: [] });
        } else {
          resolve({ error: null, cookies: Array.isArray(cookies) ? cookies : [] });
        }
      });
    });
  }

  async function grabAllData() {
    const [aisRes, accRes] = await Promise.all([
      listCookiesByUrl('https://aistudio.google.com/'),
      listCookiesByUrl('https://accounts.google.com/'),
    ]);

    const mergedMap = new Map();
    const httpOnlyNames = [];
    for (const c of [...aisRes.cookies, ...accRes.cookies]) {
      if (c && c.name && c.value && WHITELIST.has(c.name)) {
        mergedMap.set(c.name, c.value);
        if (c.httpOnly && !httpOnlyNames.includes(c.name)) {
          httpOnlyNames.push(c.name);
        }
      }
    }

    const cookieHeader = Array.from(mergedMap.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');

    const pageMeta = detectUserMetaFromPage();
    const verifiedMeta = await verifyUserAndTier(mergedMap, pageMeta);
    const hasLsid =
      mergedMap.has('LSID') || mergedMap.has('__Host-1PLSID') || mergedMap.has('__Host-3PLSID');

    return {
      ok: mergedMap.size > 0 && httpOnlyNames.length > 0 && hasLsid,
      authUser: verifiedMeta.authUser,
      g1Tier: verifiedMeta.g1Tier,
      tierVerified: verifiedMeta.verified,
      hasLsid,
      cookieCount: mergedMap.size,
      httpOnlyCount: httpOnlyNames.length,
      cookieNames: Array.from(mergedMap.keys()),
      httpOnlyNames,
      errors: {
        aistudio: aisRes.error,
        accounts: accRes.error,
      },
      cookies: cookieHeader,
    };
  }

  async function grabAllAndCopyToClipboard() {
    const payload = await grabAllData();
    if (typeof GM_setClipboard === 'function') {
      GM_setClipboard(JSON.stringify(payload, null, 2), 'text');
    }
    return payload;
  }

  function pushToLocalRelay(payload, relayBase = DEFAULT_LOCAL_RELAY) {
    return new Promise((resolve, reject) => {
      if (typeof GM_xmlhttpRequest !== 'function') {
        return reject(new Error('GM_xmlhttpRequest unavailable'));
      }
      GM_xmlhttpRequest({
        method: 'POST',
        url: `${relayBase.replace(/\/+$/, '')}/v1/accounts/add`,
        headers: { 'Content-Type': 'application/json' },
        data: JSON.stringify({
          cookies: payload.cookies,
          authUser: payload.authUser,
          g1Tier: payload.g1Tier,
        }),
        onload: (res) => {
          try {
            resolve(JSON.parse(res.responseText));
          } catch (e) {
            reject(e);
          }
        },
        onerror: (err) => reject(err),
      });
    });
  }

  // 推送到一个云端（多账号自动探测：authUser=-1 + autoAuthUser=true）
  function pushToCloudRelay(payload, relayBase, apiKey) {
    return new Promise((resolve) => {
      if (typeof GM_xmlhttpRequest !== 'function') {
        return resolve({ ok: false, target: relayBase, error: 'GM_xmlhttpRequest unavailable' });
      }
      GM_xmlhttpRequest({
        method: 'POST',
        url: `${String(relayBase).replace(/\/+$/, '')}/api/accounts/add`,
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
        data: JSON.stringify({
          cookies: payload.cookies,
          authUser: -1,
          autoAuthUser: true,
          g1Tier: payload.g1Tier,
        }),
        timeout: 30000,
        onload: (res) => {
          try {
            const d = JSON.parse(res.responseText);
            resolve({ ok: res.status >= 200 && res.status < 300 && !!d.ok, target: relayBase, status: res.status, data: d });
          } catch (e) {
            resolve({ ok: false, target: relayBase, status: res.status, error: 'bad response: ' + String(res.responseText).slice(0, 120) });
          }
        },
        onerror: (err) => resolve({ ok: false, target: relayBase, error: String(err && err.error || err || 'network error') }),
        ontimeout: () => resolve({ ok: false, target: relayBase, error: 'timeout' }),
      });
    });
  }

  // 一次推送到所有云端
  async function pushToAllClouds(payload) {
    const key = getCloudKey();
    const results = [];
    for (const relay of CLOUD_RELAYS) {
      results.push(await pushToCloudRelay(payload, relay, key));
    }
    return results;
  }

  // ===== 自动续期核心：只在已登录 AI Studio 且有有效核心 Cookie 时推送 =====
  let autoRenewRunning = false;
  async function autoRenew({ force = false } = {}) {
    if (autoRenewRunning) return { skipped: 'running' };
    if (!isAutoRenewEnabled() && !force) return { skipped: 'disabled' };
    // 只在 aistudio.google.com 页面抓（accounts.google.com 登录页 Cookie 不全）
    if (!location.hostname.endsWith('aistudio.google.com')) return { skipped: 'wrong-host' };
    const last = getLastRenewTs();
    const interval = getAutoRenewInterval();
    if (!force && last && Date.now() - last < interval) {
      return { skipped: 'throttled', nextInMs: interval - (Date.now() - last) };
    }
    autoRenewRunning = true;
    try {
      const data = await grabAllData();
      // 没登录 / Cookie 抓不全就跳过，不记录时间（下次继续尝试）
      if (!data.ok) return { skipped: 'no-cookie' };
      const results = await pushToAllClouds(data);
      const okCount = results.filter((r) => r.ok).length;
      if (okCount > 0) {
        try { localStorage.setItem(AUTO_RENEW_LAST_LS, String(Date.now())); } catch (e) {}
      }
      console.log('[WAA 自动续期] 结果:', okCount + '/' + results.length, '云端成功');
      return { ok: okCount > 0, okCount, total: results.length, results };
    } catch (e) {
      console.warn('[WAA 自动续期] 异常:', e && e.message || e);
      return { ok: false, error: String(e && e.message || e) };
    } finally {
      autoRenewRunning = false;
    }
  }

  try {
    const win = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
    win.__waaGrabToClipboard = grabAllAndCopyToClipboard;
    win.__waaPushToClouds = async () => {
      const data = await grabAllData();
      return await pushToAllClouds(data);
    };
    win.__waaAutoRenew = autoRenew;
  } catch {}

  try {
    if (typeof GM_registerMenuCommand === 'function') {
      GM_registerMenuCommand('📋 复制 WAA Cookie JSON 到剪切板', async () => {
        await grabAllAndCopyToClipboard();
      });
      GM_registerMenuCommand('🚀 推送 Cookie 到本地中转端 (127.0.0.1:18802)', async () => {
        const data = await grabAllAndCopyToClipboard();
        await pushToLocalRelay(data);
      });
      GM_registerMenuCommand('☁️ 一键续期全部云端（新号+老号，自动探测所有账号）', async () => {
        try {
          const data = await grabAllData();
          const results = await pushToAllClouds(data);
          const lines = results.map((r) => {
            const n = r.data && (r.data.added || (r.data.accounts && r.data.accounts.length)) || 0;
            return `${r.ok ? '✅' : '❌'} ${r.target.replace('https://', '')}${r.ok ? ` (${n} 个账号)` : ': ' + (r.error || r.status)}`;
          });
          window.alert('云端续期结果：\n' + lines.join('\n'));
        } catch (e) {
          window.alert('❌ 续期失败：' + (e && e.message || e));
        }
      });
      GM_registerMenuCommand('🔑 设置云端 API Key（默认 sk-waa-local-relay-key）', () => {
        const cur = getCloudKey();
        const next = window.prompt('输入云端 API Key（两个 Render 服务通用）：', cur);
        if (next && next.trim()) {
          try { localStorage.setItem(CLOUD_KEY_LS, next.trim()); } catch (e) {}
          window.alert('已保存云端 API Key。');
        }
      });
      GM_registerMenuCommand((isAutoRenewEnabled() ? '✅ 自动续期：已开启（点此关闭）' : '⛔ 自动续期：已关闭（点此开启）'), () => {
        const next = isAutoRenewEnabled() ? '0' : '1';
        try { localStorage.setItem(AUTO_RENEW_LS, next); } catch (e) {}
        window.alert(next === '1'
          ? '已开启自动续期：打开 AI Studio 页面时，每隔一段时间自动把 Cookie 续到两个云端。'
          : '已关闭自动续期，以后需要手动点按钮续期。');
      });
      GM_registerMenuCommand('⏱️ 设置自动续期间隔（默认 30 分钟）', () => {
        const curMin = Math.round(getAutoRenewInterval() / 60000);
        const input = window.prompt('输入续期间隔（分钟，最小 1 分钟）：', String(curMin));
        const n = Number(input);
        if (Number.isFinite(n) && n >= 1) {
          try { localStorage.setItem(AUTO_RENEW_INTERVAL_LS, String(n * 60000)); } catch (e) {}
          window.alert('已设置为每 ' + n + ' 分钟自动续期一次。');
        }
      });
      GM_registerMenuCommand('⚡ 立即自动续期一次（忽略间隔限制）', async () => {
        const out = await autoRenew({ force: true });
        if (out.skipped) {
          window.alert('跳过：' + out.skipped + '（需在 aistudio.google.com 页面且已登录）');
        } else {
          window.alert('续期完成：' + out.okCount + '/' + out.total + ' 云端成功');
        }
      });
    }
  } catch {}

  function ensureFloatingWidget() {
    if (!location.hostname.endsWith('google.com')) return;
    const root = document.body || document.documentElement;
    if (!root || document.getElementById('waa-tm-grab-box')) return;

    const box = document.createElement('div');
    box.id = 'waa-tm-grab-box';
    box.style.cssText = [
      'position:fixed',
      'right:20px',
      'bottom:20px',
      'z-index:2147483647',
      'display:flex',
      'gap:8px',
      'align-items:center',
    ].join(';');

    const btnCopy = document.createElement('button');
    btnCopy.id = 'waa-tm-grab-btn';
    btnCopy.textContent = '📋 复制 WAA Cookie 到剪切板';
    btnCopy.style.cssText = [
      'padding:9px 14px',
      'border-radius:8px',
      'border:1px solid #10b981',
      'background:#065f46',
      'color:#ecfdf5',
      'font-size:13px',
      'font-weight:600',
      'cursor:pointer',
      'box-shadow:0 4px 14px rgba(0,0,0,0.45)',
    ].join(';');

    btnCopy.onclick = async () => {
      btnCopy.textContent = '⏳ 正在读取 Cookie 并校验 Pro 等级...';
      const res = await grabAllAndCopyToClipboard();
      if (res.ok) {
        btnCopy.textContent = `✅ 已复制 (${res.cookieCount}项 / HttpOnly:${res.httpOnlyCount} / u=${res.authUser} / ${res.g1Tier})`;
      } else if (res.httpOnlyCount === 0) {
        btnCopy.textContent = `❌ 缺少 HttpOnly (仅${res.cookieCount}项) - 请在油猴开启 All Cookie 权限`;
      } else if (!res.hasLsid) {
        btnCopy.textContent = `⚠️ 缺少 LSID (仅${res.cookieCount}项) - 请确认已登录 accounts.google.com`;
      }
    };

    const btnPush = document.createElement('button');
    btnPush.textContent = '🚀 推送本地 18802';
    btnPush.style.cssText = [
      'padding:9px 12px',
      'border-radius:8px',
      'border:1px solid #3b82f6',
      'background:#1e3a8a',
      'color:#eff6ff',
      'font-size:13px',
      'font-weight:600',
      'cursor:pointer',
      'box-shadow:0 4px 14px rgba(0,0,0,0.45)',
    ].join(';');

    btnPush.onclick = async () => {
      btnPush.textContent = '⏳ 推送中...';
      try {
        const res = await grabAllAndCopyToClipboard();
        if (!res.ok) {
          btnPush.textContent = '❌ 缺 HttpOnly';
          return;
        }
        const out = await pushToLocalRelay(res);
        if (out && out.ok) {
          btnPush.textContent = `✅ 已入池 (${out.account.accountId.slice(0, 10)})`;
        } else {
          btnPush.textContent = '❌ 推送失败';
        }
      } catch {
        btnPush.textContent = '❌ 18802 未启动';
      }
    };

    const btnCloud = document.createElement('button');
    btnCloud.textContent = '☁️ 一键续期云端（双号）';
    btnCloud.style.cssText = [
      'padding:9px 12px',
      'border-radius:8px',
      'border:1px solid #a78bfa',
      'background:#5b21b6',
      'color:#f5f3ff',
      'font-size:13px',
      'font-weight:600',
      'cursor:pointer',
      'box-shadow:0 4px 14px rgba(0,0,0,0.45)',
    ].join(';');
    btnCloud.onclick = async () => {
      btnCloud.textContent = '⏳ 正在续期两个云端...';
      try {
        const data = await grabAllData();
        if (!data.ok) {
          btnCloud.textContent = '❌ Cookie 抓取不完整';
          return;
        }
        const results = await pushToAllClouds(data);
        const okCount = results.filter((r) => r.ok).length;
        const n = Math.max(0, ...results.map((r) => (r.data && (r.data.added || (r.data.accounts && r.data.accounts.length))) || 0));
        btnCloud.textContent = okCount === results.length
          ? `✅ 双云端已续 (${n} 账号)`
          : `⚠️ ${okCount}/${results.length} 云端成功`;
      } catch (e) {
        btnCloud.textContent = '❌ 续期失败';
      }
    };

    box.appendChild(btnCopy);
    box.appendChild(btnPush);
    box.appendChild(btnCloud);
    root.appendChild(box);
  }

  setInterval(ensureFloatingWidget, 1000);

  // ===== 自动续期定时器：每 1 分钟检查一次，到点且已登录才真正推送 =====
  let autoTimerStarted = false;
  function startAutoRenewTimer() {
    if (autoTimerStarted) return;
    autoTimerStarted = true;
    // 打开页面 8 秒后先试一次（等登录态稳定）；内部有节流，不会重复推
    setTimeout(() => { autoRenew().catch(() => {}); }, 8000);
    // 之后每分钟检查是否到点
    setInterval(() => { autoRenew().catch(() => {}); }, 60 * 1000);
    console.log('[WAA 自动续期] 已启动，开关=' + (isAutoRenewEnabled() ? '开' : '关') + '，间隔=' + Math.round(getAutoRenewInterval() / 60000) + '分钟');
  }
  if (location.hostname.endsWith('aistudio.google.com')) {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', startAutoRenewTimer, { once: true });
    } else {
      startAutoRenewTimer();
    }
  }
})();
