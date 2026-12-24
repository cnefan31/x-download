/**
 * x-resolver.js — 解析 X（Twitter）帖子里的视频直链，无需登录、无需会员。
 *
 * 原理（就是 x.com 网页版自己用的那条公开通道）：
 *   1. POST https://api.x.com/1.1/guest/activate.json      -> guest_token（访客令牌，公开接口）
 *   2. GET  https://api.x.com/graphql/<queryId>/TweetResultByRestId
 *        -> data.tweet_result_by_rest_id.result.media_entities2[].video_info.variants[]
 *   3. variants 里既有 HLS（m3u8，浏览器播放用），也有各档清晰度的 MP4 直链
 *      （video.twimg.com，公开可下、支持 Range、自带音轨）。取最高码率那一档即可。
 *
 * queryId 是 X 前端构建出来的短哈希，发版就会换。这里做了两件事：
 *   - 从 x.com 页面引用的 JS 包里自动探测当前的 queryId 并缓存；
 *   - 探测失败时退回 FALLBACK_QUERY_IDS（本文件编写时验证过的值）。
 * 请求变量同样不写死：X 往持久化查询里加必填变量（__relay_internal__pv__…）时，
 * 服务端会以 422 “must be defined” 告知变量名，这里自动补上再重试。
 *
 * 纯 ESM、零依赖，浏览器插件（service worker / popup）与 Node CLI 共用。
 */

export const PUBLIC_BEARER =
  'AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';

export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/** 已知可用的 TweetResultByRestId queryId（最后一次实测：2026-12-24，返回 200 且含 video_info）。 */
export const FALLBACK_QUERY_IDS = ['jlTznw-WEnX_ZF17qe3Pwg'];

/** 当前 x.com 前端持久化查询里声明的 relay 变量（不传会被 422 拒绝）。自适应填充是兜底。 */
export const RELAY_PV_VARS = [
  '__relay_internal__pv__xclientsfeaturesappviewerisloggedinrelayprovider',
  '__relay_internal__pv__replydownvoteenabledrelayprovider',
  '__relay_internal__pv__xclientsfeaturestweetcomponentspostctapostctafetchenabledrelayprovider',
  '__relay_internal__pv__xclientsfeaturestweetcomponentsgrokanalyzepostrelayprovider',
  '__relay_internal__pv__xclientsfeaturestranslationgroktranslatedpostenabledrelayprovider',
  '__relay_internal__pv__xclientsfeaturestranslationnoteautotranslationenabledrelayprovider',
  '__relay_internal__pv__brandpartnerlabelenabledrelayprovider',
  '__relay_internal__pv__brandpartnerreviewenabledrelayprovider',
  '__relay_internal__pv__xclientsfeaturestweetcomponentsmediavideochaptersfetchenabledrelayprovider',
  '__relay_internal__pv__brandpartnertaggingenabledrelayprovider',
  '__relay_internal__pv__composerv2enabledrelayprovider',
  '__relay_internal__pv__xclientsfeaturestweetliveeventpostcontextliveeventpostcontextenabledrelayprovider',
  '__relay_internal__pv__xclientsfeaturestweetsportspostcontextenabledrelayprovider',
];

const OPERATION = 'TweetResultByRestId';

export class XError extends Error {
  constructor(message, code = 'X_ERROR', cause) {
    super(message);
    this.name = 'XError';
    this.code = code;
    if (cause) this.cause = cause;
  }
}

// ---------------------------------------------------------------------------
// 输入解析
// ---------------------------------------------------------------------------

/** 从链接或纯数字里取出 tweet id；识别不了返回 null。 */
export function extractTweetId(input) {
  if (input == null) return null;
  const s = String(input).trim();
  if (!s) return null;
  if (/^\d{5,25}$/.test(s)) return s;
  let m = s.match(/\/status(?:es)?\/(\d+)/i);
  if (m) return m[1];
  m = s.match(/\b(\d{15,22})\b/);
  if (m) return m[1];
  return null;
}

/** 在 X 的 JS 包里找 operationName 对应的 queryId。兼容 Relay 元数据格式与旧格式。 */
export function findQueryIdInScript(source, operationName = OPERATION) {
  if (!source || typeof source !== 'string') return null;
  const esc = operationName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const q = `[\`'"]`;
  const patterns = [
    // Relay 元数据：{id:`xxx`, metadata:{}, name:`TweetResultByRestId`, ...}
    new RegExp("id\\s*:\\s*" + q + "([A-Za-z0-9_-]{15,60})" + q + "[\\s\\S]{0,200}?name\\s*:\\s*" + q + esc + q),
    new RegExp("name\\s*:\\s*" + q + esc + q + "[\\s\\S]{0,200}?id\\s*:\\s*" + q + "([A-Za-z0-9_-]{15,60})" + q),
    // 旧式 JSON 清单：{"queryId":"xxx","operationName":"TweetResultByRestId"}
    new RegExp("queryId['\"]?\\s*:\\s*['\"]([A-Za-z0-9_-]{15,60})['\"][\\s\\S]{0,200}?operationName['\"]?\\s*:\\s*['\"]" + esc + "['\"]"),
    new RegExp("operationName['\"]?\\s*:\\s*['\"]" + esc + "['\"][\\s\\S]{0,200}?queryId['\"]?\\s*:\\s*['\"]([A-Za-z0-9_-]{15,60})['\"]"),
    new RegExp("queryId\\s*:\\s*" + q + "([A-Za-z0-9_-]{15,60})" + q),
  ];
  for (const re of patterns) {
    const m = re.exec(source);
    if (m) return m[1];
  }
  return null;
}

// ---------------------------------------------------------------------------
// 响应解析
// ---------------------------------------------------------------------------

/**
 * 画质标签按「短边」算：横屏 1920x1080 与竖屏 1080x1920 都是 1080p。
 * （X 对竖屏视频的 URL 是 /vid/avc1/1080x1920/，只看 height 会误标成 1920p。）
 */
export function qualityLabel(heightOrWidth, height) {
  if (height === undefined) {
    if (!heightOrWidth || !Number.isFinite(Number(heightOrWidth))) return 'MP4';
    const h = Number(heightOrWidth);
    if (h >= 2160) return '2160p 4K';
    if (h >= 1440) return '1440p 2K';
    if (h >= 1080) return '1080p';
    if (h >= 720) return '720p';
    return `${h}p`;
  }
  const a = Number(heightOrWidth), b = Number(height);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 'MP4';
  return qualityLabel(Math.min(a, b));
}

/** 从 .../vid/avc1/1920x1080/xxx.mp4?tag=29 这类 URL 里读分辨率。 */
export function variantDims(url) {
  const m = String(url || '').match(/\/(\d{2,5})x(\d{2,5})\/[^/]+\.(?:mp4|m4s|m3u8)/);
  if (!m) return { width: null, height: null };
  return { width: Number(m[1]), height: Number(m[2]) };
}

export function normalizeMedia(m, index) {
  const variants = [];
  const seen = new Set();
  let hls = null;
  for (const v of m?.video_info?.variants ?? []) {
    if (!v || !v.url) continue;
    if (v.content_type === 'application/x-mpegURL' || /\.m3u8(\?|$)/i.test(v.url)) {
      if (!hls) hls = v.url;
      continue;
    }
    if (v.content_type && v.content_type !== 'video/mp4') continue;
    if (!/\.mp4(\?|$)/i.test(v.url)) continue;
    if (seen.has(v.url)) continue;
    seen.add(v.url);
    const dims = variantDims(v.url);
    variants.push({
      url: v.url,
      contentType: 'video/mp4',
      bitrate: Number(v.bitrate) || 0,
      width: dims.width,
      height: dims.height,
      shortSide: dims.width && dims.height ? Math.min(dims.width, dims.height) : (dims.height || null),
      label: qualityLabel(dims.width, dims.height),
    });
  }
  variants.sort((a, b) => b.bitrate - a.bitrate || (b.height || 0) - (a.height || 0));
  const type = m?.type || '';
  return {
    index,
    id: String(m?.id_str ?? m?.media_key ?? ''),
    kind: type === 'animated_gif' || type === 'gif' ? 'gif' : 'video',
    poster: m?.media_url_https ?? null,
    width: m?.original_info?.width ?? null,
    height: m?.original_info?.height ?? null,
    durationMs: m?.video_info?.duration_millis ?? null,
    hls,
    variants,
  };
}

/**
 * 把 GraphQL 响应归一化成：
 * { tweetId, author:{name,screenName}, text, createdAt, media:[{id,kind,poster,durationMs,variants:[...]}] }
 * 帖子不存在/不可见时返回 null。
 */
export function parseTweetResult(json, fallbackTweetId = '') {
  const payload = json?.data?.tweet_result_by_rest_id ?? json?.data?.tweetResult;
  let result = payload?.result;
  if (!result) return null;
  if (result.__typename === 'TweetWithVisibilityResults' && result.tweet) result = result.tweet;
  const typename = result.__typename || '';
  if (/Unavailable|Tombstone/i.test(typename)) return null;
  if (!result.rest_id && !result.legacy) return null;

  const userResult = result.core?.user_results?.result ?? result.user_results?.result ?? {};
  const user = userResult.core ?? userResult.legacy ?? userResult ?? {};
  const author = {
    name: user.name ?? userResult.name ?? '',
    screenName: user.screen_name ?? user.screenName ?? userResult.screen_name ?? '',
  };
  const text = result.details?.full_text ?? result.legacy?.full_text ?? '';
  const createdMs = Number(result.details?.created_at_ms);
  const createdAt = Number.isFinite(createdMs) && createdMs > 0
    ? new Date(createdMs).toISOString()
    : (result.legacy?.created_at ?? null);

  const entities =
    result.media_entities2 ??
    result.legacy?.extended_entities?.media ??
    result.legacy?.entities?.media ??
    [];

  const media = [];
  for (const m of entities) {
    if (!m || !m.video_info || !Array.isArray(m.video_info.variants)) continue;
    media.push(normalizeMedia(m, media.length));
  }

  const tweetId = String(result.rest_id ?? fallbackTweetId);
  const tweet = {
    tweetId,
    author,
    text,
    createdAt,
    media,
    url: `https://x.com/${author.screenName || 'i'}/status/${tweetId}`,
        source: 'own',
  };

  // 引用推文（转推带评论）：正文没有视频时，把被引用帖的视频也带上，并标明出处。
  const quoted = result.quoted_tweet_results?.result ?? result.quoted_status_result?.result ?? null;
  if (quoted) {
    const q = parseTweetResult({ data: { tweet_result_by_rest_id: { result: quoted } } });
    if (q && q.media.length) {
      q.source = 'quoted';
      q.url = `https://x.com/${q.author.screenName || 'i'}/status/${q.tweetId}`;
      q.media = q.media.map((m, i) => ({ ...m, index: media.length + i, quoted: true }));
      tweet.media = media.concat(q.media);
      tweet.quoted = { tweetId: q.tweetId, author: q.author, text: q.text };
    }
  }
  return tweet;
}

/**
 * 解析 GraphQL 响应里的「受限」标记。若返回非 null，说明这条帖子被 X 挡在了访客通道之外：
 *   { kind:'tombstone', reason, text, screenName }  —— TweetTombstone（年龄限制 / 敏感内容）
 *   { kind:'unavailable', reason }                  —— TweetUnavailable 等
 * 调用方可以用登录态再试一次（见 resolveTweet 的 allowLoggedIn 选项）。
 */
export function parseRestricted(json) {
  const payload = json?.data?.tweet_result_by_rest_id ?? json?.data?.tweetResult;
  let result = payload?.result;
  if (!result) return null;
  if (result.__typename === 'TweetWithVisibilityResults' && result.tweet) result = result.tweet;
  const typename = result.__typename || '';
  if (/Tombstone/i.test(typename)) {
    const t = result.tombstone || {};
    const user = t.user_results?.result || {};
    const screenName = user.core?.screen_name ?? user.legacy?.screen_name ?? '';
    return {
      kind: 'tombstone',
      tombstoneType: t.__typename || typename,
      text: t.text?.text || '',
      screenName,
      reason: /age-restricted|adult/i.test(t.text?.text || '') ? 'age_restricted' : 'restricted',
    };
  }
  if (/Unavailable/i.test(typename)) {
    return { kind: 'unavailable', reason: 'unavailable' };
  }
  return null;
}

// ---------------------------------------------------------------------------
// 选择与命名
// ---------------------------------------------------------------------------

/**
 * 选一档画质。preference: 'best' | 数字或 '1080' | 画质标签（'1080p'）。
 * 指定高度时选「不超过它且码率最高」的一档；都不满足则退回最小一档。
 */
export function pickVariant(media, preference = 'best') {
  const vs = media?.variants ?? [];
  if (!vs.length) return null;
  if (preference == null || preference === '' || preference === 'best' || preference === 'max') {
    return vs.reduce((a, b) => (b.bitrate > a.bitrate ? b : a));
  }
  if (typeof preference === 'string' && /p$/i.test(preference) && !/^\d+$/.test(preference)) {
    const hit = vs.find((v) => v.label.toLowerCase() === preference.toLowerCase());
    if (hit) return hit;
  }
  const target = typeof preference === 'number' ? preference : parseInt(String(preference), 10);
  if (!Number.isFinite(target)) return vs.reduce((a, b) => (b.bitrate > a.bitrate ? b : a));
  const side = (v) => (v.shortSide || (v.width && v.height ? Math.min(v.width, v.height) : v.height) || 0);
  const eligible = vs.filter((v) => { const sd = side(v); return sd && sd <= target; });
  if (eligible.length) return eligible.reduce((a, b) => (b.bitrate > a.bitrate ? b : a));
  return vs.reduce((a, b) => ((side(a) || 1e9) <= (side(b) || 1e9) ? a : b));
}

/** 去掉文件名里不允许的字符（macOS/Windows 通用）。 */
export function sanitizeFilenamePart(input, fallback = 'x') {
  const cleaned = String(input ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '_')
    .slice(0, 80);
  return cleaned || fallback;
}

/** 生成下载路径（chrome.downloads 的 filename 用 / 分子目录）。 */
export function buildFilename(tweet, media, variant, { folder = 'X视频' } = {}) {
  const quoted = !!media?.quoted && tweet?.quoted;
  const ownerScreen = quoted ? tweet.quoted.author?.screenName : tweet?.author?.screenName;
  const ownerId = quoted ? tweet.quoted.tweetId : tweet?.tweetId;
  const who = sanitizeFilenamePart(ownerScreen || 'x');
  const side = variant?.shortSide || (variant?.width && variant?.height ? Math.min(variant.width, variant.height) : variant?.height);
  const q = side ? `${side}p` : sanitizeFilenamePart(variant?.label || 'video', 'video');
  const parts = [who, ownerId ?? 'unknown'];
  const ownCount = (tweet?.media ?? []).filter((m) => !m.quoted).length;
  if (ownCount > 1) parts.push(`p${(media?.index ?? 0) + 1}`);
  parts.push(q);
  if (quoted && tweet?.tweetId !== ownerId) parts.push(`q-${tweet.tweetId}`);
  const name = parts.join('_') + '.mp4';
  const dir = String(folder ?? '').replace(/^\/+|\/+$/g, '');
  return dir ? `${dir}/${name}` : name;
}

// ---------------------------------------------------------------------------
// 网络
// ---------------------------------------------------------------------------

export function memoryStore() {
  const m = new Map();
  return {
    async get(k) { return m.get(k); },
    async set(k, v) { m.set(k, v); },
    async remove(k) { m.delete(k); },
  };
}

/**
 * 从 x.com 页面引用的 JS 包里探测当前 TweetResultByRestId 的 queryId。
 * 失败返回 null（调用方会退回 FALLBACK_QUERY_IDS）。
 */
export async function discoverQueryId({
  fetchImpl = (...a) => globalThis.fetch(...a),
  userAgent = DEFAULT_USER_AGENT,
  pageUrl = 'https://x.com/',
} = {}) {
  const res = await fetchImpl(pageUrl, {
    headers: { 'user-agent': userAgent, accept: 'text/html' },
    redirect: 'follow',
    credentials: 'omit',
  });
  if (!res.ok) throw new XError(`无法打开 ${pageUrl}（HTTP ${res.status}）`, 'DISCOVERY');
  const html = await res.text();
  const urls = new Set();
  const re = /https:\/\/abs\.twimg\.com\/[A-Za-z0-9_./-]+\.js/g;
  let m;
  while ((m = re.exec(html))) urls.add(m[0]);
  for (const u of urls) {
    try {
      const r = await fetchImpl(u, { headers: { 'user-agent': userAgent } });
      if (!r.ok) continue;
      const src = await r.text();
      const id = findQueryIdInScript(src, OPERATION);
      if (id) return id;
    } catch {
      /* 单个脚本失败不影响其它 */
    }
  }
  return null;
}

export class XResolver {
  /**
   * @param {object} [opts]
   * @param {Function} [opts.fetchImpl]  访客态 fetch（默认 globalThis.fetch）
   * @param {Function} [opts.loggedInFetch]  可选：带浏览器已登录会话的 fetch。
   *        签名 async (url) => { status, text }，url 是 x.com 同源的 i/api/graphql 地址。
   *        CLI 没有浏览器会话，不传即可；扩展里由 background service worker 用 cookies 权限
   *        读 ct0 + credentials:'include' 代发（见 extension/background.js 的 loggedInFetch）。
   * @param {object} [opts.store]  持久化（memoryStore() 或 chrome.storage 适配）
   * @param {string} [opts.userAgent]
   * @param {Function} [opts.now]
   */
  constructor({ fetchImpl, store, userAgent, now = () => Date.now(), loggedInFetch = null } = {}) {
    this.fetchImpl = fetchImpl || ((...a) => globalThis.fetch(...a));
    this.store = store || memoryStore();
    this.userAgent = userAgent || DEFAULT_USER_AGENT;
    this.now = now;
    this.loggedInFetch = loggedInFetch;
  }

  /** 用浏览器已登录会话重查一次同一条 GraphQL。拿不到就返回 null。 */
  async _tryLoggedIn(id) {
    if (typeof this.loggedInFetch !== 'function') return null;
    try {
      const queryId = await this.getQueryId();
      const variables = {
        restId: id, withCommunity: false, includePromotedContent: false, withVoice: false, withFocalTweet: true,
      };
      for (const n of RELAY_PV_VARS) variables[n] = false;
      const url = 'https://x.com/i/api/graphql/' + queryId + '/TweetResultByRestId' +
        '?variables=' + encodeURIComponent(JSON.stringify(variables)) +
        '&features=' + encodeURIComponent('{}') + '&fieldToggles=' + encodeURIComponent('{}');
      const out = await this.loggedInFetch(url);
      if (!out || out.status !== 200 || !out.text) return null;
      let json = null;
      try { json = JSON.parse(out.text); } catch { return null; }
      const tweet = parseTweetResult(json, id);
      return tweet || null;
    } catch {
      return null;
    }
  }

  async _fetch(url, init = {}) {
    try {
      // 关键：绝不携带浏览器里已登录的 X cookie。
      // Edge 已登录 X 时，带 cookie 请求 guest/activate 会得到 401/403（X 拒绝混用登录态与访客态）；
      // 这里模拟的是「未登录的普通浏览器」，和网页播放器在访客状态下的行为一致。
      return await this.fetchImpl(url, { credentials: 'omit', ...init });
    } catch (e) {
      throw new XError(`网络错误：${e?.message || e}`, 'NETWORK', e);
    }
  }

  async guestToken(force = false) {
    const key = 'xvd.guestToken';
    if (!force) {
      const c = await this.store.get(key);
      if (c && c.token && c.expiresAt > this.now()) return c.token;
    }
    const res = await this._fetch('https://api.x.com/1.1/guest/activate.json', {
      method: 'POST',
      headers: { authorization: `Bearer ${PUBLIC_BEARER}`, 'user-agent': this.userAgent },
    });
    let json = null;
    try { json = await res.json(); } catch { /* ignore */ }
    if (!res.ok || !json?.guest_token) {
      throw new XError(`获取 X 访客令牌失败（HTTP ${res.status}）`, 'GUEST_TOKEN');
    }
    await this.store.set(key, { token: json.guest_token, expiresAt: this.now() + 2.5 * 3600 * 1000 });
    return json.guest_token;
  }

  /**
   * 取 QueryId。首次直接用内置的已知值（不发网络请求）；只有发生 404 才去 x.com 探测新值。
   */
  async getQueryId(force = false, staleId = null) {
    const key = 'xvd.queryId';
    if (!force) {
      const c = await this.store.get(key);
      if (c && c.id) return c.id;
      const fb = FALLBACK_QUERY_IDS[0];
      try { await this.store.set(key, { id: fb, at: this.now() }); } catch { /* ignore */ }
      return fb;
    }
    let id = null;
    try {
      id = await discoverQueryId({ fetchImpl: this.fetchImpl, userAgent: this.userAgent });
    } catch {
      id = null;
    }
    if (!id || id === staleId) {
      id = FALLBACK_QUERY_IDS.find((x) => x !== staleId) || id || staleId;
    }
    if (id) {
      try { await this.store.set(key, { id, at: this.now() }); } catch { /* ignore */ }
    }
    return id;
  }

  /**
   * 解析一条帖子的可下载视频。返回 parseTweetResult 的归一化对象（media 可能为空数组）。
   *
   * 默认先走「访客通道」。若访客通道被 X 拒绝（TweetTombstone，最常见的是年龄限制/敏感内容，
   * 访客只能看到「Age-restricted adult content … you'll need to log in」），并且在浏览器环境里
   * 有已登录的 X 会话（allowLoggedIn: true 时），就带上浏览器自己的 cookie + csrf 重查一次同一条
   * GraphQL —— 也就是 x.com 页面自己在登录态下做的那个请求，不伪造任何凭据。
   * 依然拿不到视频时，给出能说明原因的 XError（code: RESTRICTED），而不是含糊的「帖子不存在」。
   *
   * @param {string} tweetId
   * @param {{ allowLoggedIn?: boolean }} [opts]
   * @throws XError
   */
  async resolveTweet(tweetId, opts = {}) {
    const id = extractTweetId(tweetId);
    if (!id) throw new XError('无法识别的帖子链接或 ID', 'BAD_INPUT');

    const variables = {
      restId: id,
      withCommunity: false,
      includePromotedContent: false,
      withVoice: false,
      withFocalTweet: true,
    };
    for (const n of RELAY_PV_VARS) variables[n] = false;

    let queryId = await this.getQueryId();
    let token = await this.guestToken();
    let requery = 0;
    let reauth = 0;
    const features = '{}';
    const fieldToggles = '{}';

    for (let attempt = 0; attempt < 48; attempt++) {
      const url =
        `https://api.x.com/graphql/${queryId}/TweetResultByRestId` +
        `?variables=${encodeURIComponent(JSON.stringify(variables))}` +
        `&features=${encodeURIComponent(features)}` +
        `&fieldToggles=${encodeURIComponent(fieldToggles)}`;
      const res = await this._fetch(url, {
        headers: {
          authorization: `Bearer ${PUBLIC_BEARER}`,
          'x-guest-token': token,
          'x-twitter-active-user': 'yes',
          'x-twitter-client-language': 'en',
          'user-agent': this.userAgent,
        },
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* not json */ }
      const first = json?.errors?.[0];

      if (res.status === 200 && json) {
        if (!json.data) {
          throw new XError(`X 返回错误：${first?.message || text.slice(0, 120)}`, 'API');
        }
        const tweet = parseTweetResult(json, id);
        if (tweet) return tweet;

        // 访客通道被拒（Tombstone / Unavailable）：尝试用浏览器已登录会话重查
        const restricted = parseRestricted(json);
        if (restricted) {
          const logged = opts.allowLoggedIn ? await this._tryLoggedIn(id) : null;
          if (logged) return logged;
          if (restricted.kind === 'tombstone') {
            const adult = restricted.reason === 'age_restricted';
            let msg;
            if (adult) {
              msg = typeof this.loggedInFetch === 'function'
                ? '这条帖子是年龄限制内容：未登录访客看不到，需要在浏览器里登录 X（已登录的话会自动带上登录态重试；没登录就登录后重新点一次）'
                : '这条帖子是年龄限制内容：只对已登录的 X 用户可见（命令行没有浏览器登录态，请在已登录 X 的浏览器里用扩展下载）';
            } else {
              msg = `这条帖子被 X 限制，访客不可见${restricted.text ? `（${restricted.text.slice(0, 60)}…）` : ''}`;
            }
            throw new XError(msg, 'RESTRICTED');
          }
        }
        throw new XError('帖子不存在、不可见或已被删除', 'NOT_FOUND');
      }

      // 1) X 往前端持久化查询里加了必填变量："must be defined" -> 补一个 false 再试
      if (res.status === 422 && first?.message === 'must be defined' && first?.path?.[0] === 'variable' && first?.path?.[1]) {
        const name = first.path[1];
        if (name in variables) {
          throw new XError(`X 请求校验失败：变量 ${name} 被拒绝`, 'VALIDATION');
        }
        variables[name] = false;
        continue;
      }

      // 2) queryId 过期（发版轮换）-> 重新探测
      if (res.status === 404 && /Query not found/i.test(text)) {
        if (requery >= 2) throw new XError('X 的 GraphQL queryId 已失效，且自动探测失败', 'QUERY_ID');
        requery++;
        const stale = queryId;
        try { await this.store.remove('xvd.queryId'); } catch { /* ignore */ }
        queryId = await this.getQueryId(true, stale);
        if (!queryId || queryId === stale) throw new XError('无法确定可用的 GraphQL queryId', 'QUERY_ID');
        continue;
      }

      // 3) 访客令牌过期 -> 重新申请
      if ((res.status === 403 || res.status === 401) && (first?.code === 239 || /Bad guest token/i.test(text))) {
        if (reauth >= 2) throw new XError('无法获取可用的 X 访客令牌', 'GUEST_TOKEN');
        reauth++;
        token = await this.guestToken(true);
        continue;
      }

      if (res.status === 429) {
        throw new XError('请求过于频繁（HTTP 429），请稍后再试', 'RATE_LIMITED');
      }

      throw new XError(
        `X 接口返回 HTTP ${res.status}${first?.message ? `：${first.message}` : ''}`,
        `HTTP_${res.status}`
      );
    }
    throw new XError('解析失败：请求参数协商未收敛', 'VALIDATION');
  }
}
