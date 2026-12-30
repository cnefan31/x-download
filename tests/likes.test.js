import test from 'node:test';
import assert from 'node:assert/strict';
import {
  collectTimelinePage, buildLikesPlan, tweetFromEntry, LIKES_QUERY_ID,
} from '../lib/likes.js';

function videoTweet({ id = '2138000000000000001', screen = 'tester', name = 'Tester', w = 1920, h = 1080 } = {}) {
  return {
    __typename: 'Tweet',
    rest_id: id,
    core: { user_results: { result: { __typename: 'User', core: { name, screen_name: screen }, rest_id: '123' } } },
    details: { full_text: 'look at this', created_at_ms: 1700000000000 },
    legacy: {
      full_text: 'look at this',
      extended_entities: {
        media: [{
          id_str: '1', type: 'video',
          original_info: { width: w, height: h },
          video_info: {
            duration_millis: 1000,
            variants: [
              { content_type: 'application/x-mpegURL', url: 'https://video.twimg.com/x/pl/abc.m3u8' },
              { content_type: 'video/mp4', bitrate: 832000, url: `https://video.twimg.com/x/vid/avc1/1280x720/mid.mp4?tag=14` },
              { content_type: 'video/mp4', bitrate: 2176000, url: `https://video.twimg.com/x/vid/avc1/1920x1080/hd.mp4?tag=14` },
            ],
          },
        }],
      },
    },
  };
}

function pageOf(tweetResults, { cursor = 'CURSOR_BOTTOM_1', extra = [] } = {}) {
  const entries = tweetResults.map((r, i) => ({
    entryId: `tweet-${r.rest_id || i}`,
    content: { __typename: 'TimelineTimelineItem', itemContent: { __typename: 'TimelineTweet', tweet_results: { result: r } } },
  }));
  if (cursor) entries.push({ entryId: 'cursor-bottom-1', content: { __typename: 'TimelineTimelineCursor', cursorType: 'Bottom', value: cursor } });
  entries.push(...extra);
  return {
    data: { user: { result: { timeline: { timeline: { instructions: [{ type: 'TimelineAddEntries', entries }] } } } } },
  };
}

test('collectTimelinePage：解析视频推文、返回 bottom cursor 与条目数', () => {
  const noVideo = videoTweet({ id: '2138000000000000002', screen: 'other' });
  delete noVideo.legacy.extended_entities.media;
  const page = pageOf([
    videoTweet(),
    noVideo,
    // 包装类型：TweetWithVisibilityResults
    { __typename: 'TweetWithVisibilityResults', tweet: videoTweet({ id: '2138000000000000003' }) },
  ]);
  const r = collectTimelinePage(page);
  assert.equal(r.cursor, 'CURSOR_BOTTOM_1');
  assert.equal(r.entryCount, 3);
  assert.equal(r.tweets.length, 2);
  assert.deepEqual(r.tweets.map((t) => t.tweetId).sort(), ['2138000000000000001', '2138000000000000003']);
  // 取到的是 720p 那档（码率最高的是 1920x1080 那条，但 URL 写 1920x1080 → label 1080p）
  const v = r.tweets[0].media[0].variants[0];
  assert.equal(v.label, '1080p');
});

test('buildLikesPlan：生成与扩展一致的下载文件名，跳过去重后的重复推文', () => {
  const t = tweetFromEntry({ content: { itemContent: { tweet_results: { result: videoTweet() } } } });
  const plan = buildLikesPlan([t, t]);
  assert.equal(plan.length, 1);
  assert.equal(plan[0].file, 'tester_2138000000000000001_1080p.mp4');
  assert.equal(plan[0].label, '1080p');
  assert.equal(plan[0].bitrate, 2176000);
  assert.match(plan[0].url, /1920x1080\/hd\.mp4/);
  assert.ok(plan[0].url.endsWith('?tag=14'));
  assert.equal(plan[0].screenName, 'tester');
  // 指定画质：1080 档其实还是最高；720 档应选 mid（832000）
  const p720 = buildLikesPlan([t], { quality: 720 });
  assert.equal(p720[0].bitrate, 832000);
  assert.equal(p720[0].label, '720p');
});

test('tweetFromEntry：Tombstone/Unavailable 返回 null，不抛错', () => {
  assert.equal(tweetFromEntry({ content: { itemContent: { tweet_results: { result: { __typename: 'TweetTombstone', tombstone: { text: { text: 'Age-restricted adult content' } } } } } } }), null);
  assert.equal(tweetFromEntry({ content: { itemContent: { tweet_results: { result: { __typename: 'TweetUnavailable' } } } } }), null);
  assert.equal(tweetFromEntry({}), null);
});

test('LIKE 查询的 queryId 常量看起来是合法 queryId', () => {
  assert.match(LIKES_QUERY_ID, /^[A-Za-z0-9_-]{16,}$/);
});
