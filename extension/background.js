/**
 * background.js — MV3 service worker，负责所有网络与下载。
 *
 * 消息协议：
 *   { type:'xvd:download', tweetId, quality? }  -> { ok, count, files:[...] } | { ok:false, error }
 *   { type:'xvd:resolve',  tweetId }            -> { ok, tweet }（不下载，给 popup 展示画质列表）
 *   { type:'xvd:getSettings' } / { type:'xvd:setSettings', settings }
 */
import {
  XResolver, XError, pickVariant, buildFilename, extractTweetId, PUBLIC_BEARER,
} from './shared/x-resolver.js';

const DEFAULT_SETTINGS = { quality: 'best', folder: 'X视频' };

// ---- 持久化存储（chrome.storage.local 的节流封装） --------------------------

const store = {
  async get(key) {
    const o = await chrome.storage.local.get(key);
    return o[key];
  },
  async set(key, value) {
    await chrome.storage.local.set({ [key]: value });
  },
  async remove(key) {
    await chrome.storage.local.remove(key);
  },
};

async function getSettings() {
  const o = await chrome.storage.local.get('xvd.settings');
  return { ...DEFAULT_SETTINGS, ...(o['xvd.settings'] || {}) };
}

/**
 * 用浏览器里「已登录的 X 会话」发一个同源请求（服务 worker 自带 x.com 的 host 权限 + cookies 权限）。
 * 只在访客通道被 X 拒绝（年龄限制 / 敏感内容 → TweetTombstone）时才会被调用：
 *   - 先向 chrome.cookies 读 ct0（X 的 CSRF token，httpOnly=false 的普通 cookie）；
 *   - 再 fetch https://x.com/i/api/graphql/... 带 credentials:'include' 让浏览器自动附带 x.com 的
 *     登录 cookie（auth_token 是 httpOnly，JS 读不到也不需要读），并带上与页面一致的 x-csrf-token 头。
 * 这正是 x.com 页面在登录态下自己发的那个请求，没有伪造或窃取任何凭据。
 * 首页没有登录 x.com 时，ct0 不存在 -> 直接返回 null，由调用方给出「需要登录」的提示。
 */
async function loggedInFetch(url) {
  let ct0 = null;
  try {
    const c = await chrome.cookies.get({ url: 'https://x.com', name: 'ct0' });
    ct0 = c && c.value ? c.value : null;
  } catch {
    ct0 = null;
  }
  if (!ct0) return { status: 0, text: '', reason: 'not_logged_in' };
  try {
    const r = await fetch(url, {
      credentials: 'include',
      headers: {
        authorization: `Bearer ${PUBLIC_BEARER}`,
        'x-csrf-token': ct0,
        'x-twitter-auth-type': 'OAuth2Session',
        'x-twitter-active-user': 'yes',
        'x-twitter-client-language': 'en',
      },
    });
    return { status: r.status, text: await r.text(), reason: null };
  } catch (e) {
    return { status: 0, text: '', reason: String(e?.message || e) };
  }
}

const resolver = new XResolver({ store, loggedInFetch });

// ---- 下载 ---------------------------------------------------------------------

/** 用 chrome.downloads 下文件；URL 带签名/时效，但 download 在 SW 里发起带 host 权限。 */
function chromeDownload(url, filename, conflictAction = 'uniquify') {
  return new Promise((resolve, reject) => {
    chrome.downloads.download(
      { url, filename, conflictAction, saveAs: false },
      (downloadId) => {
        if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
        else if (downloadId === undefined) reject(new Error('下载未启动（可能文件名非法）'));
        else resolve(downloadId);
      }
    );
  });
}

/**
 * 解析一条帖子，按设置的画质下载其中所有视频。
 * 同一个 tweetId 并发点击时复用同一个 Promise。
 */
const inflight = new Map();

async function handleDownload(tweetIdRaw, overrideQuality) {
  const tweetId = extractTweetId(tweetIdRaw);
  if (!tweetId) throw new XError('无法识别帖子 ID', 'BAD_INPUT');
  if (inflight.has(tweetId)) return inflight.get(tweetId);
  const p = (async () => {
    const settings = await getSettings();
    const quality = overrideQuality || settings.quality || 'best';
    const tweet = await resolver.resolveTweet(tweetId, { allowLoggedIn: true });
    if (!tweet.media.length) throw new XError('这条帖子里没有可下载的视频 / GIF', 'NO_MEDIA');

    const files = [];
    for (const m of tweet.media) {
      const v = pickVariant(m, quality);
      if (!v) continue;
      const filename = buildFilename(tweet, m, v, { folder: settings.folder || 'X视频' });
      try {
        const downloadId = await chromeDownload(v.url, filename);
        files.push({ downloadId, filename, label: v.label, bitrate: v.bitrate, url: v.url });
      } catch (e) {
        files.push({ error: e?.message || String(e), filename, label: v.label });
      }
    }
    const ok = files.filter((f) => f.downloadId !== undefined).length;
    if (!ok) throw new XError(files[0]?.error || '下载启动失败', 'DOWNLOAD');
    return { ok: true, count: ok, files, tweet: { tweetId: tweet.tweetId, author: tweet.author, text: tweet.text } };
  })();
  inflight.set(tweetId, p);
  try {
    return await p;
  } finally {
    inflight.delete(tweetId);
  }
}

async function handleResolve(tweetIdRaw) {
  const tweetId = extractTweetId(tweetIdRaw);
  if (!tweetId) throw new XError('无法识别帖子 ID', 'BAD_INPUT');
  const tweet = await resolver.resolveTweet(tweetId, { allowLoggedIn: true });
  return { ok: true, tweet };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return undefined;
  const run = async () => {
    switch (msg.type) {
      case 'xvd:download':
        try { return await handleDownload(msg.tweetId, msg.quality); }
        catch (e) { return { ok: false, error: e instanceof XError ? e.message : String(e?.message || e) }; }
      case 'xvd:resolve':
        try { return await handleResolve(msg.tweetId); }
        catch (e) { return { ok: false, error: e instanceof XError ? e.message : String(e?.message || e) }; }
      case 'xvd:getSettings': {
        const settings = await getSettings();
        return { ok: true, settings };
      }
      case 'xvd:setSettings': {
        const cur = await getSettings();
        const next = { ...cur, ...(msg.settings || {}) };
        await chrome.storage.local.set({ 'xvd.settings': next });
        return { ok: true, settings: next };
      }
      default:
        return undefined;
    }
  };
  // 返回 true 表示异步 sendResponse
  run().then(sendResponse).catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
  return true;
});
