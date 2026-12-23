/**
 * popup.js — 扩展弹窗。
 *   · 列出当前标签页上检测到的视频帖子（来自 content.js 的扫描结果）
 *   · 粘贴任意 X 链接解析
 *   · 选画质、一键下载（network 都在 background 做）
 */
const $ = (id) => document.getElementById(id);

const state = { tabId: null, tabUrl: '', items: [], settings: { quality: 'best', folder: 'X视频' } };

function toast(msg, isErr = false) {
  let t = document.querySelector('.toast');
  if (!t) { t = document.createElement('div'); t.className = 'toast'; document.body.appendChild(t); }
  t.textContent = msg;
  t.classList.toggle('err', isErr);
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), 2600);
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function send(msg) {
  return await chrome.runtime.sendMessage(msg);
}

/** 读设置并同步到 UI */
async function loadSettings() {
  const r = await send({ type: 'xvd:getSettings' });
  if (r?.ok) state.settings = r.settings;
  $('qualitySel').value = ['best', '2160', '1080', '720', '480'].includes(state.settings.quality) ? state.settings.quality : 'best';
  $('folderInp').value = state.settings.folder || 'X视频';
}

async function saveSettings(patch) {
  const r = await send({ type: 'xvd:setSettings', settings: patch });
  if (r?.ok) state.settings = r.settings;
}

// ---------------------------------------------------------------------------
// 当前标签页
// ---------------------------------------------------------------------------

async function loadTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  state.tabId = tab?.id ?? null;
  state.tabUrl = tab?.url || '';
  const isX = /^https:\/\/(x|twitter)\.com\//i.test(state.tabUrl);
  if (!isX) {
    $('tabState').textContent = '请先打开 x.com 的帖子页面（或时间线），再点这个图标。';
    $('detected').innerHTML = '';
    return;
  }
  $('tabState').innerHTML = '<span class="spin"></span> 正在扫描页面…';
  $('detected').innerHTML = '';
  try {
    const resp = await chrome.tabs.sendMessage(state.tabId, { type: 'xvd:scan' });
    state.items = resp?.items || [];
    renderDetected();
  } catch (e) {
    $('tabState').textContent = '无法读取页面（刷新 x.com 页面后再试，或确认扩展已启用）。';
  }
}

function renderDetected() {
  const box = $('detected');
  if (!state.items.length) {
    $('tabState').textContent = '当前页面没有检测到带视频的帖子。可以往下滚动后点「重新扫描」，或在下方粘贴帖子链接。';
    box.innerHTML = '';
    return;
  }
  $('tabState').textContent = `检测到 ${state.items.length} 条含视频的帖子`;
  box.innerHTML = state.items.map((it, i) => itemHTML(it, i, 'det')).join('');
  box.querySelectorAll('[data-dl]').forEach((b) => b.addEventListener('click', onDownloadClick));
  // 点击整条帖子 → 跳到该帖子
  box.querySelectorAll('[data-open]').forEach((b) => b.addEventListener('click', () => {
    const id = b.getAttribute('data-open');
    chrome.tabs.create({ url: `https://x.com/i/status/${id}` });
  }));
}

function itemHTML(it, i, prefix) {
  const who = it.author ? `@${esc(it.author)}` : esc(it.author || '帖子');
  const name = it.authorName ? `${esc(it.authorName)} <span class="handle">${who}</span>` : who;
  return `
    <div class="item" data-idx="${i}">
      <div class="who">${name}<span class="meta">· ${it.videos} 个视频</span></div>
      ${it.text ? `<div class="txt" title="${esc(it.text)}">${esc(it.text)}</div>` : ''}
      <div class="ops">
        <button class="ghost" data-open="${esc(it.tweetId)}" title="在新标签页打开这条帖子">打开帖子</button>
        <select data-q="${prefix}-${i}" title="画质">
          <option value="">默认（${esc(qualityText(state.settings.quality))}）</option>
          <option value="best">最高画质</option>
          <option value="2160">4K 2160p</option>
          <option value="1080">1080p</option>
          <option value="720">720p</option>
          <option value="480">480p</option>
        </select>
        <button class="primary" data-dl="${esc(it.tweetId)}" data-qsel="${prefix}-${i}">下载</button>
      </div>
    </div>`;
}

function qualityText(q) {
  return ({ best: '最高画质', '2160': '4K', '1080': '1080p', '720': '720p', '480': '480p' })[q] || q || '最高画质';
}

async function onDownloadClick(ev) {
  const btn = ev.currentTarget;
  const tweetId = btn.getAttribute('data-dl');
  const sel = document.querySelector(`select[data-q="${btn.getAttribute('data-qsel')}"]`);
  const quality = sel?.value || undefined;
  btn.disabled = true;
  const old = btn.textContent;
  btn.innerHTML = '<span class="spin"></span>';
  try {
    const resp = await send({ type: 'xvd:download', tweetId, quality });
    if (resp?.ok) {
      btn.textContent = `✔ 已开始 (${resp.count})`;
      btn.style.background = 'var(--ok)';
      toast(`已开始下载 ${resp.count} 个文件 → 下载/${state.settings.folder}`);
    } else {
      btn.textContent = old;
      btn.disabled = false;
      toast(resp?.error || '下载失败', true);
    }
  } catch (e) {
    btn.textContent = old;
    btn.disabled = false;
    toast(String(e?.message || e), true);
  }
}

// ---------------------------------------------------------------------------
// 手动粘贴链接
// ---------------------------------------------------------------------------

$('urlForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const url = $('urlInput').value.trim();
  if (!url) return;
  const box = $('manualResult');
  box.hidden = false;
  box.innerHTML = '<div class="state"><span class="spin"></span> 正在解析…</div>';
  const resp = await send({ type: 'xvd:resolve', tweetId: url });
  if (!resp?.ok) {
    box.innerHTML = `<div class="state" style="color:var(--err)">✗ ${esc(resp?.error || '解析失败')}</div>`;
    return;
  }
  const t = resp.tweet;
  if (!t.media.length) {
    box.innerHTML = `<div class="state">这条帖子里没有可下载的视频 / GIF。</div>`;
    return;
  }
  const qualities = [...new Set(t.media.flatMap((m) => m.variants.map((v) => v.label)))];
  const who = t.author?.screenName ? `@${esc(t.author.screenName)}` : '';
  box.innerHTML = `
    <div class="item">
      <div class="who">${esc(t.author?.name || '')} <span class="handle">${who}</span></div>
      <div class="txt" title="${esc(t.text)}">${esc(t.text || '')}</div>
      <div class="meta">${t.media.length} 个视频 · ${t.media.reduce((a, m) => a + m.variants.length, 0)} 档画质可选</div>
      <div class="ops">
        <select id="manualQ">
          <option value="">默认（${esc(qualityText(state.settings.quality))}）</option>
          ${qualities.map((q) => `<option value="${esc(q)}">${esc(q)}</option>`).join('')}
        </select>
        <button class="primary" id="manualDl">下载全部</button>
      </div>
      ${t.quoted ? `<div class="meta">含引用帖 @${esc(t.quoted.author?.screenName || '')} 的视频</div>` : ''}
    </div>`;
  $('manualDl').addEventListener('click', async () => {
    const btn = $('manualDl');
    const q = $('manualQ').value || undefined;
    btn.disabled = true;
    btn.innerHTML = '<span class="spin"></span>';
    const r = await send({ type: 'xvd:download', tweetId: t.tweetId, quality: q });
    if (r?.ok) { btn.textContent = `✔ 已开始 (${r.count})`; toast('已开始下载 → 下载/' + state.settings.folder); }
    else { btn.textContent = '下载全部'; btn.disabled = false; toast(r?.error || '下载失败', true); }
  });
});

$('rescanBtn').addEventListener('click', loadTab);
$('qualitySel').addEventListener('change', () => saveSettings({ quality: $('qualitySel').value }));
$('folderInp').addEventListener('change', () => saveSettings({ folder: $('folderInp').value.trim() || 'X视频' }));

(async () => {
  await loadSettings();
  await loadTab();
})();
