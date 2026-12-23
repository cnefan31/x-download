/**
 * content.js — 运行在 x.com / twitter.com 页面里的内容脚本。
 *
 * 职责：
 *   1. 扫描页面上的帖子（article），找出含 <video> 的帖子；
 *   2. 给每个视频右上角挂一个「⬇ 下载」按钮；
 *   3. 点击后把帖子 ID 发给 service worker 解析并下载；
 *   4. 响应 popup 的查询：返回当前页面检测到的全部视频帖子。
 *
 * 纯 DOM 操作，不发任何网络请求（解析与下载都在 background 里做）。
 */
(() => {
  if (globalThis.__xvdContentLoaded) return;
  globalThis.__xvdContentLoaded = true;

  const STATUS_RE = /^\/([A-Za-z0-9_]+)\/status\/(\d+)/;
  let detected = []; // [{ tweetId, author, text, hasVideo, elements }]

  // ---------------------------------------------------------------------
  // 页面 → 帖子 的对应
  // ---------------------------------------------------------------------

  /** 从一个 article 里找出这条帖子自己的 ID（不含引用帖的 ID / 不含图片子链接）。 */
  function tweetIdOfArticle(article) {
    // 1) 时间戳链接（最可靠）：指向 /<user>/status/<id>
    const links = article.querySelectorAll('a[href*="/status/"]');
    const cands = [];
    for (const a of links) {
      const href = a.getAttribute('href') || '';
      const m = href.match(STATUS_RE);
      if (m) cands.push(m[2]);
    }
    if (!cands.length) return null;
    // 帖子自身 ID 在 DOM 里出现最多（时间链接、分析链接等）；取出现次数最多的
    const counts = new Map();
    for (const c of cands) counts.set(c, (counts.get(c) || 0) + 1);
    let best = null;
    let n = 0;
    for (const [id, k] of counts) if (k > n) { best = id; n = k; }
    return best;
  }

  function authorOfArticle(article) {
    // 帖子顶部作者栏形如 /<user>，取前两个链接里第一个非空文本的 @handle
    const spans = article.querySelectorAll('div[dir="auto"]');
    for (const s of spans) {
      const t = (s.textContent || '').trim();
      if (/^@[A-Za-z0-9_]+$/.test(t)) return t.slice(1);
    }
    // 退化：从 status 链接里拿用户名
    const m = (article.querySelector('a[href*="/status/"]')?.getAttribute('href') || '').match(/^\/([A-Za-z0-9_]+)\/status\//);
    return m ? m[1] : '';
  }

  function textOfArticle(article) {
    const el = article.querySelector('[data-testid="tweetText"]');
    if (el) return (el.innerText || '').trim().slice(0, 160);
    const divs = article.querySelectorAll('div[dir="auto"][lang]');
    for (const d of divs) {
      const t = (d.innerText || '').trim();
      if (t && !t.startsWith('@') && t.length > 0) return t.slice(0, 160);
    }
    return '';
  }

  /** 这张帖子里真正属于它的视频元素（排除引用帖里的 video — 引用帖在独立 article 里，一般不会混）。 */
  function videosOfArticle(article) {
    return [...article.querySelectorAll('video')];
  }

  // ---------------------------------------------------------------------
  // 按钮
  // ---------------------------------------------------------------------

  const STYLE_ID = 'xvd-style';
  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = `
      .xvd-btn{position:absolute;top:8px;inset-inline-end:8px;z-index:60;display:inline-flex;align-items:center;gap:4px;
        height:30px;padding:0 10px;border-radius:9999px;border:0;cursor:pointer;font:600 12px/1 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;
        color:#fff;background:rgba(0,0,0,.72);backdrop-filter:blur(4px);box-shadow:0 1px 4px rgba(0,0,0,.35);}
      .xvd-btn:hover{background:rgba(29,155,240,.95)}
      .xvd-btn:disabled{opacity:.8;cursor:default}
      .xvd-btn.xvd-done{background:rgba(0,186,124,.92)}
      .xvd-btn.xvd-err{background:rgba(244,33,46,.92)}
      .xvd-host{position:relative}
    `;
    document.head.appendChild(st);
  }

  function setBtnState(btn, state, label) {
    btn.classList.toggle('xvd-done', state === 'done');
    btn.classList.toggle('xvd-err', state === 'error');
    btn.disabled = state === 'busy' || state === 'done';
    btn.textContent = label;
  }

  function attachButton(video, tweetId) {
    const parent = video.parentElement;
    if (!parent) return;
    if (parent.querySelector(':scope > .xvd-btn')) return; // 已有
    parent.classList.add('xvd-host');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'xvd-btn';
    btn.textContent = '⬇ 下载视频';
    btn.title = '下载这条帖子里的视频（最高画质）';
    btn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      setBtnState(btn, 'busy', '⏳ 解析中…');
      try {
        const resp = await chrome.runtime.sendMessage({ type: 'xvd:download', tweetId });
        if (resp && resp.ok) setBtnState(btn, 'done', `✔ 已开始下载${resp.count > 1 ? ` (${resp.count} 个)` : ''}`);
        else setBtnState(btn, 'error', '✗ ' + ((resp && resp.error) || '失败'));
      } catch (err) {
        setBtnState(btn, 'error', '✗ ' + (err?.message || err));
      }
    });
    parent.appendChild(btn);
  }

  // ---------------------------------------------------------------------
  // 扫描
  // ---------------------------------------------------------------------

  function scan() {
    ensureStyle();
    const articles = [...document.querySelectorAll('article')];
    const found = [];
    const seenIds = new Set();
    for (const article of articles) {
      const vids = videosOfArticle(article);
      if (!vids.length) continue;
      const tweetId = tweetIdOfArticle(article);
      if (!tweetId) continue;
      if (seenIds.has(tweetId)) continue;
      seenIds.add(tweetId);
      found.push({
        tweetId,
        author: authorOfArticle(article),
        text: textOfArticle(article),
        videos: vids.length,
      });
      // 只在第一个视频挂按钮（一个帖子多个视频时，点一次会下全部）
      attachButton(vids[0], tweetId);
    }
    detected = found;
  }

  let pending = null;
  function scheduleScan() {
    if (pending) return;
    pending = setTimeout(() => { pending = null; scan(); }, 800);
  }

  const mo = new MutationObserver(scheduleScan);
  mo.observe(document.documentElement, { childList: true, subtree: true });
  scan();
  scheduleScan();

  // ---------------------------------------------------------------------
  // 与 popup / background 的消息
  // ---------------------------------------------------------------------

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg?.type === 'xvd:scan') {
      scan();
      sendResponse({ ok: true, items: detected, url: location.href });
      return true;
    }
    return undefined;
  });
})();
