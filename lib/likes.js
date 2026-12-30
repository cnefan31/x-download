/**
 * likes.js — 「喜欢的历史」时间线（Likes GraphQL）的解析与下载计划。
 *
 * x.com/i/history/likes 是逐步加载的时间线：页面滚动时前端带着 cursor 继续请求
 *   GET https://x.com/i/api/graphql/<queryId>/Likes?variables=<{userId,count,cursor,...}>
 * 这里把一页响应里的 instructions（TimelineAddEntries）解析成归一化推文（复用 x-resolver 的
 * parseTweetResult），再展开成一条条「要下载的视频」清单。纯函数，无网络依赖，便于单测。
 */

import { parseTweetResult, pickVariant, buildFilename } from './x-resolver.js';

/** Likes 查询的 queryId（实测 2026-12-31）。X 发版轮换后需要更新。 */
export const LIKES_QUERY_ID = 'T3d9dQSqYsXq277yhUgNJQ';

/** 一页时间线响应里所有的 instructions（兼容新旧两种响应路径）。 */
export function timelineInstructions(json) {
  return (
    json?.data?.user?.result?.timeline?.timeline?.instructions ??
    json?.data?.user?.result?.timeline?.instructions ??
    []
  );
}

/**
 * 一条 TimelineTweet 条目 → 归一化推文（parseTweetResult 的返回结构）。
 * 不支持的条目不抛错，返回 null。
 */
export function tweetFromEntry(entry) {
  const result = entry?.content?.itemContent?.tweet_results?.result;
  if (!result) return null;
  let r = result;
  if (r.__typename === 'TweetWithVisibilityResults' && r.tweet) r = r.tweet;
  if (/Tombstone|Unavailable/i.test(r.__typename || '')) return null;
  const t = parseTweetResult({ data: { tweet_result_by_rest_id: { result: r } } }, String(r.rest_id || ''));
  return t;
}

/**
 * 解析一页 Likes 响应：
 *   { tweets: 含视频的归一化推文[], cursor: 下一页的 bottom cursor（没有就是 null）, entryCount }
 */
export function collectTimelinePage(json) {
  const instructions = timelineInstructions(json);
  const tweets = [];
  let cursor = null;
  let entryCount = 0;
  for (const ins of instructions) {
    for (const e of ins.entries || []) {
      if (e.entryId?.startsWith('cursor-bottom-')) {
        const v = e.content?.value;
        if (v) cursor = v;
        continue;
      }
      if (!e.entryId?.startsWith('tweet-')) continue;
      entryCount++;
      const t = tweetFromEntry(e);
      if (t && t.media?.length) tweets.push(t);
    }
  }
  return { tweets, cursor, entryCount };
}

/**
 * 把归一化推文展开成下载清单。每条媒体一项：
 *   { key, tweetId, screenName, label, bitrate, durationMs, kind, url, file, quoted }
 * file 是相对 <outDir> 的文件名（与扩展 buildFilename(tweet, media, variant, {folder:''}) 一致）。
 */
export function buildLikesPlan(tweets, { quality = 'best' } = {}) {
  const items = [];
  const seen = new Set();
  for (const t of tweets) {
    if (!t || !t.tweetId || seen.has(t.tweetId)) continue;
    seen.add(t.tweetId);
    for (const m of t.media || []) {
      const v = pickVariant(m, quality);
      if (!v) continue;
      const file = buildFilename(t, m, v, { folder: '' });
      items.push({
        key: `${t.tweetId}:${m.index}`,
        tweetId: t.tweetId,
        screenName: t.author?.screenName || '',
        kind: m.kind,
        label: v.label,
        bitrate: v.bitrate || 0,
        durationMs: m.durationMs || null,
        width: v.width || null,
        height: v.height || null,
        quoted: !!m.quoted,
        url: v.url,
        file,
      });
    }
  }
  return items;
}
