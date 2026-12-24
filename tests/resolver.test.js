import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  extractTweetId, findQueryIdInScript, variantDims, qualityLabel, normalizeMedia,
  parseTweetResult, parseRestricted, pickVariant, buildFilename, sanitizeFilenamePart,
  XResolver, XError, memoryStore, FALLBACK_QUERY_IDS, RELAY_PV_VARS,
} from '../lib/x-resolver.js';

const here = dirname(fileURLToPath(import.meta.url));
const single = JSON.parse(fs.readFileSync(join(here, 'fixture-tweet.json'), 'utf8'));
const multi = JSON.parse(fs.readFileSync(join(here, 'fixture-multi.json'), 'utf8'));
// 访客通道被年龄限制挡住时的真实响应（TweetTombstone / BlurredMediaTombstone）
const tombstone = JSON.parse(fs.readFileSync(join(here, 'fixture-tombstone.json'), 'utf8'));
// 同一帖在浏览器已登录会话下的真实响应（完整 Tweet，视频在 media_entities2）
const restrictedTweet = JSON.parse(fs.readFileSync(join(here, 'fixture-restricted-tweet.json'), 'utf8'));

test('extractTweetId 识别各种帖子链接形态', () => {
  assert.equal(extractTweetId('https://x.com/SpaceX/status/2123997911696429540'), '2123997911696429540');
  assert.equal(extractTweetId('https://x.com/SpaceX/status/2123997911696429540?s=20&t=abc'), '2123997911696429540');
  assert.equal(extractTweetId('https://twitter.com/i/web/status/2123997911696429540/video/1'), '2123997911696429540');
  assert.equal(extractTweetId('https://x.com/i/status/2123997911696429540'), '2123997911696429540');
  assert.equal(extractTweetId('2123997911696429540'), '2123997911696429540');
  assert.equal(extractTweetId('https://x.com/home'), null);
  assert.equal(extractTweetId(''), null);
});

test('findQueryIdInScript 兼容 Relay 元数据与旧格式', () => {
  const bt = String.fromCharCode(96);
  const relay = ['e(', bt, 'TweetResultByRestId$parameters-5Ziv1FJ-', bt, ',(e=>{params:{id:', bt, 'jlTznw-WEnX_ZF17qe3Pwg', bt, ',metadata:{},name:', bt, 'TweetResultByRestId', bt, ',operationKind:', bt, 'query', bt, '}}']; 
  assert.equal(findQueryIdInScript(relay.join(''), 'TweetResultByRestId'), 'jlTznw-WEnX_ZF17qe3Pwg');
  const legacy = '{"queryId":"AbCdEfGhIjKlMnOpQrStUv","operationName":"TweetResultByRestId","operationType":"query"}';
  assert.equal(findQueryIdInScript(legacy, 'TweetResultByRestId'), 'AbCdEfGhIjKlMnOpQrStUv');
  assert.equal(findQueryIdInScript('nothing here', 'TweetResultByRestId'), null);
});

test('variantDims / qualityLabel 从 URL 解析分辨率', () => {
  assert.deepEqual(variantDims('https://video.twimg.com/amplify_video/1/vid/avc1/1920x1080/abc.mp4?tag=29'), { width: 1920, height: 1080 });
  assert.equal(qualityLabel(2160), '2160p 4K');
  assert.equal(qualityLabel(1080), '1080p');
  assert.equal(qualityLabel(null), 'MP4');
});

test('parseTweetResult 归一化单视频帖', () => {
  const t = parseTweetResult(single);
  assert.equal(t.tweetId, '2123997911696429540');
  assert.equal(t.author.screenName, 'SpaceX');
  assert.equal(t.author.name, 'SpaceX');
  assert.match(t.text, /Falcon 9/);
  assert.equal(t.media.length, 1);
  const m = t.media[0];
  assert.equal(m.kind, 'video');
  assert.equal(m.durationMs, 26560);
  assert.equal(m.variants.length, 5, '应只保留 video/mp4 直链（m3u8 单独放 hls）');
  assert.ok(m.hls && m.hls.includes('.m3u8'));
  assert.ok(m.poster.includes('pbs.twimg.com'));
  // 码率降序
  for (let i = 1; i < m.variants.length; i++) assert.ok(m.variants[i - 1].bitrate >= m.variants[i].bitrate);
  assert.deepEqual(m.variants.map((v) => v.height), [2160, 1080, 720, 360, 270]);
  assert.equal(m.variants[0].label, '2160p 4K');
});

test('parseTweetResult 处理多视频帖', () => {
  const t = parseTweetResult(multi);
  assert.equal(t.media.length, 4);
  assert.deepEqual(t.media.map((m) => m.index), [0, 1, 2, 3]);
  for (const m of t.media) assert.equal(m.variants.length, 5);
  // 每个视频的 id 唯一
  assert.equal(new Set(t.media.map((m) => m.id)).size, 4);
});

test('parseTweetResult 对不可见/空结果返回 null', () => {
  assert.equal(parseTweetResult(null), null);
  assert.equal(parseTweetResult({}), null);
  assert.equal(parseTweetResult({ data: { tweet_result_by_rest_id: { result: { __typename: 'TweetTombstone' } } } }), null);
  assert.equal(parseTweetResult({ data: { tweet_result_by_rest_id: { result: { __typename: 'TweetUnavailable' } } } }), null);
});

test('parseTweetResult 展开 TweetWithVisibilityResults 包装', () => {
  const inner = single.data.tweet_result_by_rest_id.result;
  const wrapped = { data: { tweet_result_by_rest_id: { result: { __typename: 'TweetWithVisibilityResults', tweet: inner } } } };
  const t = parseTweetResult(wrapped);
  assert.equal(t.tweetId, '2123997911696429540');
  assert.equal(t.media.length, 1);
});

test('parseTweetResult 带出引用帖的视频并标记来源', () => {
  const q = {
    data: {
      tweet_result_by_rest_id: {
        result: {
          __typename: 'Tweet', rest_id: '100',
          core: { user_results: { result: { core: { name: 'A', screen_name: 'a' } } } },
          details: { full_text: 'look at this', created_at_ms: 1700000000000 },
          media_entities2: [],
          quoted_tweet_results: { result: JSON.parse(JSON.stringify(single.data.tweet_result_by_rest_id.result)) },
        },
      },
    },
  };
  const t = parseTweetResult(q);
  assert.equal(t.media.length, 1);
  assert.equal(t.media[0].quoted, true);
  assert.equal(t.media[0].index, 0);
  assert.equal(t.quoted.tweetId, '2123997911696429540');
  assert.equal(t.quoted.author.screenName, 'SpaceX');
});

test('pickVariant: best 取最高码率；指定档位取不超过它的最高档', () => {
  const m = parseTweetResult(single).media[0];
  assert.equal(pickVariant(m, 'best').height, 2160);
  assert.equal(pickVariant(m, 1080).height, 1080);
  assert.equal(pickVariant(m, '1080p').height, 1080);
  assert.equal(pickVariant(m, 720).height, 720);
  assert.equal(pickVariant(m, 500).height, 360);
  assert.equal(pickVariant(m, 100).height, 270, '都不满足时退回最小档');
  assert.equal(pickVariant(m, undefined).height, 2160);
  assert.equal(pickVariant({ variants: [] }, 'best'), null);
});

test('buildFilename 生成安全的路径，多视频带序号，引用帖带来源标记', () => {
  const t = parseTweetResult(single);
  const v = pickVariant(t.media[0], 1080);
  assert.equal(buildFilename(t, t.media[0], v, { folder: 'X视频' }), 'X视频/SpaceX_2123997911696429540_1080p.mp4');
  const mt = parseTweetResult(multi);
  const mv = pickVariant(mt.media[2], 'best');
  assert.equal(buildFilename(mt, mt.media[2], mv, { folder: '' }), 'SpaceX_2135775985538830724_p3_2160p.mp4');
  assert.equal(sanitizeFilenamePart('a/b:c*d?"e<f>g|h'), 'a_b_c_d__e_f_g_h');
  assert.equal(sanitizeFilenamePart('   '), 'x');
});

test('XResolver: 自适应补齐必填变量、401/403 换令牌、404 探测 queryId', async () => {
  const calls = [];
  let guestN = 0;
  const store = memoryStore();
  const fakeFetch = async (url, init) => {
    calls.push({ url, init });
    if (url.includes('guest/activate')) {
      guestN++;
      return new Response(JSON.stringify({ guest_token: 'gt-' + guestN }), { status: 200 });
    }
    if (url.includes('graphql/')) {
      const vars = JSON.parse(new URL(url).searchParams.get('variables'));
      // 第一次：缺一个必填变量
      if (!('__relay_internal__pv__newflag' in vars)) {
        return new Response(JSON.stringify({ errors: [{ message: 'must be defined', path: ['variable', '__relay_internal__pv__newflag'] }] }), { status: 422 });
      }
      // 第二次：令牌过期
      if (init.headers['x-guest-token'] === 'gt-1') {
        return new Response(JSON.stringify({ errors: [{ message: 'Bad guest token', code: 239 }] }), { status: 403 });
      }
      return new Response(JSON.stringify(single), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };
  const r = new XResolver({ fetchImpl: fakeFetch, store });
  const t = await r.resolveTweet('2123997911696429540');
  assert.equal(t.media.length, 1);
  const graphqlCalls = calls.filter((c) => c.url.includes('graphql/'));
  assert.equal(graphqlCalls.length, 3, '422 -> 422(必须变量) -> 403 -> 200');
  // 第 1 次 graphql 的变量里不应含新 flag
  const v1 = JSON.parse(new URL(graphqlCalls[0].url).searchParams.get('variables'));
  assert.ok(!('__relay_internal__pv__newflag' in v1));
  // 第 2 次应已补上
  const v2 = JSON.parse(new URL(graphqlCalls[1].url).searchParams.get('variables'));
  assert.equal(v2['__relay_internal__pv__newflag'], false);
  // 至少申请了两次访客令牌
  assert.equal(guestN, 2);
});

test('XResolver: queryId 404 会自动探测并重试', async () => {
  const store = memoryStore();
  const newId = 'NEWQUERYID_1234567890abcd';
  let graphqlHits = 0;
  const fakeFetch = async (url) => {
    if (url.includes('guest/activate')) return new Response(JSON.stringify({ guest_token: 'gt' }), { status: 200 });
    if (url === 'https://x.com/') {
      return new Response('<html><script src="https://abs.twimg.com/x/entry.js"></script></html>', { status: 200 });
    }
    if (url.endsWith('.js')) {
      const bt = String.fromCharCode(96);
      return new Response('params:{id:' + bt + newId + bt + ',metadata:{},name:' + bt + 'TweetResultByRestId' + bt + ',operationKind:' + bt + 'query' + bt + '}', { status: 200 });
    }
    if (url.includes('/graphql/')) {
      graphqlHits++;
      if (url.includes(FALLBACK_QUERY_IDS[0])) return new Response('{"message":"Query not found"}', { status: 404 });
      if (url.includes(newId)) return new Response(JSON.stringify(single), { status: 200 });
    }
    return new Response('nf', { status: 404 });
  };
  const r = new XResolver({ fetchImpl: fakeFetch, store });
  const t = await r.resolveTweet('2123997911696429540');
  assert.equal(t.media.length, 1);
  assert.equal(graphqlHits, 2);
});

test('XResolver: 429 与非法输入给出明确错误码', async () => {
  const r1 = new XResolver({ fetchImpl: async () => new Response('{}', { status: 200 }), store: memoryStore() });
  await assert.rejects(() => r1.resolveTweet('not a link'), (e) => e instanceof XError && e.code === 'BAD_INPUT');
  const fake = async (url) => {
    if (url.includes('guest/activate')) return new Response(JSON.stringify({ guest_token: 'gt' }), { status: 200 });
    return new Response('{}', { status: 429 });
  };
  const r2 = new XResolver({ fetchImpl: fake, store: memoryStore() });
  await assert.rejects(() => r2.resolveTweet('2123997911696429540'), (e) => e instanceof XError && e.code === 'RATE_LIMITED');
});

test('RELATED: 默认变量表与 FALLBACK 常量非空', () => {
  assert.ok(FALLBACK_QUERY_IDS.length >= 1);
  assert.ok(RELAY_PV_VARS.length >= 10);
});

test('XResolver: 所有请求都带 credentials:omit（已登录 Edge 下不带 X 登录 cookie）', async () => {
  const seen = [];
  const fakeFetch = async (url, init) => {
    seen.push({ url, cred: init?.credentials });
    if (url.includes('guest/activate')) return new Response(JSON.stringify({ guest_token: 'gt' }), { status: 200 });
    return new Response(JSON.stringify(single), { status: 200 });
  };
  const r = new XResolver({ fetchImpl: fakeFetch, store: memoryStore() });
  await r.resolveTweet('2123997911696429540');
  assert.ok(seen.length >= 2);
  assert.ok(seen.every((s) => s.cred === 'omit'), '每个请求都必须 credentials:omit');
});

test('竖屏视频按短边定画质档位（1080x1920 → 1080p，不再误标 1920p）', () => {
  const m = normalizeMedia({
    id_str: '1', type: 'video',
    original_info: { width: 1080, height: 1920 },
    video_info: { duration_millis: 1000, variants: [
      { content_type: 'video/mp4', bitrate: 2074000, url: 'https://video.twimg.com/x/vid/avc1/1080x1920/a.mp4?tag=29' },
      { content_type: 'video/mp4', bitrate: 577000, url: 'https://video.twimg.com/x/vid/avc1/720x1280/b.mp4?tag=29' },
      { content_type: 'video/mp4', bitrate: 256000, url: 'https://video.twimg.com/x/vid/avc1/480x852/c.mp4?tag=29' },
    ] },
  }, 0);
  assert.deepEqual(m.variants.map((v) => v.label), ['1080p', '720p', '480p']);
  assert.deepEqual(m.variants.map((v) => v.shortSide), [1080, 720, 480]);
  // 选 1080 档应命中竖屏 1080p
  assert.equal(pickVariant(m, 1080).height, 1920);
  // 文件名用短边
  assert.match(buildFilename({ tweetId: '9', author: { screenName: 'u' }, media: [m] }, m, m.variants[0], { folder: '' }), /1080p\.mp4$/);
});

test('qualityLabel 兼容单参数旧调用', () => {
  assert.equal(qualityLabel(1080), '1080p');
  assert.equal(qualityLabel(2160), '2160p 4K');
  assert.equal(qualityLabel(1080, 1920), '1080p');
  assert.equal(qualityLabel(1920, 1080), '1080p');
});

// ---------------------------------------------------------------------------
// 年龄限制 / 敏感内容：访客通道被 Tombstone 挡住时用浏览器登录态重查
// ---------------------------------------------------------------------------

test('parseRestricted 识别年龄限制 Tombstone（带原因、原文、用户名）', () => {
  const r = parseRestricted(tombstone);
  assert.equal(r.kind, 'tombstone');
  assert.equal(r.tombstoneType, 'BlurredMediaTombstone');
  assert.equal(r.reason, 'age_restricted');
  assert.equal(r.screenName, 'bestofakrepkral');
  assert.match(r.text, /Age-restricted adult content/);
  // 该响应本身确实解析不出推文（parseTweetResult 走的是同一条 null 分支）
  assert.equal(parseTweetResult(tombstone), null);
});

test('parseRestricted 识别 TweetUnavailable，正常推文返回 null', () => {
  const u = parseRestricted({ data: { tweet_result_by_rest_id: { result: { __typename: 'TweetUnavailable' } } } });
  assert.deepEqual(u, { kind: 'unavailable', reason: 'unavailable' });
  assert.equal(parseRestricted(single), null);
  assert.equal(parseRestricted(multi), null);
  assert.equal(parseRestricted(null), null);
  assert.equal(parseRestricted({}), null);
  // TweetWithVisibilityResults 包装里的 Tombstone 也要认
  const w = parseRestricted({ data: { tweet_result_by_rest_id: { result: {
    __typename: 'TweetWithVisibilityResults',
    tweet: { __typename: 'TweetTombstone', tombstone: { text: { text: 'Age-restricted adult content' } } },
  } } } });
  assert.equal(w.kind, 'tombstone');
  assert.equal(w.reason, 'age_restricted');
});

test('登录态响应可被 parseTweetResult 解析出 720p 视频', () => {
  const t = parseTweetResult(restrictedTweet);
  assert.equal(t.tweetId, '2135466375485243736');
  assert.equal(t.author.screenName, 'bestofakrepkral');
  assert.equal(t.media.length, 1);
  const m = t.media[0];
  assert.equal(m.kind, 'video');
  assert.deepEqual(m.variants.map((v) => v.bitrate), [1280000, 832000, 432000]);
  assert.deepEqual(m.variants.map((v) => v.label), ['720p', '540p', '320p']);
  assert.match(m.variants[0].url, /^https:\/\/video\.twimg\.com\/amplify_video\/2135398129793118208\/vid\/avc1\/720x720\/.*\.mp4/);
  assert.match(m.hls, /\.m3u8/);
});

function tombstoneFetch(seen) {
  return async (url, init) => {
    if (url.includes('guest/activate')) return new Response(JSON.stringify({ guest_token: 'gt' }), { status: 200 });
    if (seen) seen.push({ url, init });
    return new Response(JSON.stringify(tombstone), { status: 200 });
  };
}

test('XResolver: 访客 Tombstone + allowLoggedIn + 有效登录态 -> 返回登录态推文', async () => {
  const guestSeen = [];
  const loggedUrls = [];
  const loggedInFetch = async (url) => {
    loggedUrls.push(url);
    return { status: 200, text: JSON.stringify(restrictedTweet) };
  };
  const r = new XResolver({ fetchImpl: tombstoneFetch(guestSeen), store: memoryStore(), loggedInFetch });
  const t = await r.resolveTweet('https://x.com/bestofakrepkral/status/2135466375485243736', { allowLoggedIn: true });
  assert.equal(t.tweetId, '2135466375485243736');
  assert.equal(t.media.length, 1);
  assert.equal(t.media[0].variants[0].bitrate, 1280000);
  // 访客请求仍然必须 credentials:omit（不能把登录 cookie 带给 api.x.com 的访客请求）
  assert.equal(guestSeen.length, 1);
  assert.ok(guestSeen.every((s) => s.init?.credentials === 'omit'));
  // 登录态用的是 x.com 同源地址 + 同一个 queryId / variables
  assert.equal(loggedUrls.length, 1);
  const u = new URL(loggedUrls[0]);
  assert.equal(u.origin, 'https://x.com');
  assert.match(u.pathname, new RegExp('^/i/api/graphql/' + FALLBACK_QUERY_IDS[0] + '/TweetResultByRestId$'));
  const vars = JSON.parse(u.searchParams.get('variables'));
  assert.equal(vars.restId, '2135466375485243736');
  assert.equal(vars.withFocalTweet, true);
  assert.equal(vars.includePromotedContent, false);
});

test('XResolver: allowLoggedIn 时登录态也拿不到 -> 抛 RESTRICTED（明确说需要登录）', async () => {
  const r = new XResolver({
    fetchImpl: tombstoneFetch(), store: memoryStore(),
    loggedInFetch: async () => ({ status: 0, text: '', reason: 'not_logged_in' }),
  });
  await assert.rejects(() => r.resolveTweet('2135466375485243736', { allowLoggedIn: true }),
    (e) => e instanceof XError && e.code === 'RESTRICTED' && /年龄限制/.test(e.message));
});

test('XResolver: 默认（CLI / 未传 allowLoggedIn）不调用 loggedInFetch，直接抛 RESTRICTED', async () => {
  let called = 0;
  const r = new XResolver({
    fetchImpl: tombstoneFetch(), store: memoryStore(),
    loggedInFetch: async () => { called++; return { status: 200, text: JSON.stringify(restrictedTweet) }; },
  });
  await assert.rejects(() => r.resolveTweet('2135466375485243736'),
    (e) => e instanceof XError && e.code === 'RESTRICTED' && /年龄限制/.test(e.message));
  assert.equal(called, 0);
});

test('XResolver: 登录态返回 403 / 非 JSON / TweetUnavailable -> 回退到 RESTRICTED，不抛别的错', async () => {
  for (const loggedInFetch of [
    async () => ({ status: 403, text: '{"errors":[{"code":353}]}' }),
    async () => ({ status: 200, text: 'not json' }),
    async () => ({ status: 200, text: JSON.stringify(tombstone) }),
    async () => { throw new Error('boom'); },
    async () => null,
  ]) {
    const r = new XResolver({ fetchImpl: tombstoneFetch(), store: memoryStore(), loggedInFetch });
    await assert.rejects(() => r.resolveTweet('2135466375485243736', { allowLoggedIn: true }),
      (e) => e instanceof XError && e.code === 'RESTRICTED');
  }
});

test('XResolver: 非年龄限制的 Tombstone -> 文案仍说明被限制；TweetUnavailable 仍按 NOT_FOUND', async () => {
  const odd = { data: { tweet_result_by_rest_id: { result: { __typename: 'TweetTombstone', tombstone: { text: { text: 'This post is unavailable' } } } } } };
  const r1 = new XResolver({
    fetchImpl: async (url) => url.includes('guest/activate')
      ? new Response(JSON.stringify({ guest_token: 'gt' }), { status: 200 })
      : new Response(JSON.stringify(odd), { status: 200 }),
    store: memoryStore(),
  });
  await assert.rejects(() => r1.resolveTweet('2135466375485243736'),
    (e) => e instanceof XError && e.code === 'RESTRICTED' && /限制/.test(e.message));

  const un = { data: { tweet_result_by_rest_id: { result: { __typename: 'TweetUnavailable' } } } };
  const r2 = new XResolver({
    fetchImpl: async (url) => url.includes('guest/activate')
      ? new Response(JSON.stringify({ guest_token: 'gt' }), { status: 200 })
      : new Response(JSON.stringify(un), { status: 200 }),
    store: memoryStore(),
  });
  await assert.rejects(() => r2.resolveTweet('2135466375485243736'),
    (e) => e instanceof XError && e.code === 'NOT_FOUND');
});
