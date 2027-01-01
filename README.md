# X 视频下载器

下载 X（Twitter）帖子里的视频，**无需登录、无需会员**。

## 下载安装（GitHub Releases）

- **[v1.1.0 Release](https://github.com/cnefan31/x-download/releases/tag/v1.1.0)**
  - `x-video-downloader-1.1.0.zip` — 浏览器插件（解压后「加载解压缩的扩展」）
  - `x-video-downloader-1.1.0.crx` — 已签名的扩展打包件（可用时直接拖进 `edge://extensions/`）
  - 源码也可用 `git clone https://github.com/cnefan31/x-download` 后按下面步骤使用

**v1.1.0 新增**：检测并下载**年龄限制 / 敏感内容**帖子的视频 —— 访客通道被 X 挡住时，扩展会用你浏览器里已登录的 X 会话重查一次（见下文「年龄限制 / 敏感内容」）。

- **Edge / Chrome 浏览器插件**：在 x.com 页面上自动检测视频，视频右上角出现「⬇ 下载视频」按钮，点一下即可保存最高画质 MP4（也可在工具栏弹窗里选画质、粘贴链接下载）。
- **命令行 `xvd`**：`node bin/xvd.js <帖子链接>`，一行命令下载。

## 原理（为什么不登录也能下）

X 的网页版本身就用**访客通道**（`guest_token`）向 `api.x.com/graphql/.../TweetResultByRestId` 取帖子数据，播放器拿到其中 `video_info.variants` 的 `video.twimg.com` 直链来播放。本工具走的是**同一条公开通道**，拿到的是网页播放器实际在用的同一份 MP4 地址（每个清晰度一档，自带音轨）。

不是破解会员权限：访客请求显式 `credentials: 'omit'`（**不携带**浏览器里已登录的 X cookie），完全模拟一个未登录的普通浏览器——所以已登录的 Edge 里也能正常工作。只有访客通道被 X 拒绝的少数帖子（见下）才会额外用一次浏览器自己的登录会话。

X 发版轮换 GraphQL `queryId` 时会自动从 x.com 的 JS 包里探测新的；X 新增必填查询变量时按 422 报错里的变量名自动补齐。仍有内核写死的兜底值。

## 年龄限制 / 敏感内容

有一部分帖子（通常是成人内容 / 敏感媒体）访客通道会返回 `TweetTombstone`（「Age-restricted adult content…you'll need to log in」），以前会误报成「帖子不存在、不可见或已被删除」。v1.1.0 起：

- **扩展**：访客通道命中 Tombstone 时，如果浏览器里**已经登录了 X**，会带上你自己的登录会话（`credentials: 'include'`）对 `x.com/i/api/graphql/.../TweetResultByRestId` 重查一次 —— 就是 x.com 页面在登录态下自己发的那个请求，拿到 `media_entities2` 里的视频直链正常下载。
  - 需要 `cookies` 权限：用来读 `ct0`（X 的 CSRF token，普通 cookie）放到 `x-csrf-token` 请求头；`auth_token` 是 httpOnly，由浏览器自动附带。
  - 这种复用只在你浏览器本来就在登录 X 时发生；没登录就还是一条明确的「这条帖子是年龄限制内容，需要先在浏览器里登录 X」提示（错误码 `RESTRICTED`），不再是含糊的「不存在」。
  - 从 v1.0.0 升级：`edge://extensions/` 里点「重新加载」重新授予新增的 `cookies` 权限即可。
- **CLI**：没有浏览器会话，不支持这类帖子，会提示「年龄限制内容，需要登录」。

## 目录

```
extension/            浏览器插件（可直接「加载解压缩的扩展」）
  manifest.json       MV3
  content.js          页面脚本：扫描帖子里的 <video>，挂下载按钮
  background.js       Service Worker：解析 + chrome.downloads 下载
  popup.html/css/js   工具栏弹窗：检测列表、选画质、粘贴链接
  shared/x-resolver.js 解析核心（与 CLI 共用同一份）
  icons/
lib/x-resolver.js     解析核心（解析、选档、命名）
lib/likes.js          「喜欢的历史」时间线解析 → 下载清单
lib/downloader.js     Node 下载器（断点续传、进度）
bin/xvd.js            命令行入口
bin/xvd-likes.js      批量下载「喜欢的历史」里的所有视频
tests/                29 个单测 + 真实响应 fixture（含年龄限制 Tombstone / 登录态响应）
dist/                 打包产物（zip / crx / pem）
```

## 安装到 Edge

**已装好**：Edge → `edge://extensions/` → 开发人员模式已开 → 「加载解压缩的扩展」选 `extension/` 目录。

在新机器上安装：

1. 解压 `dist/x-video-downloader-1.1.0.zip` 到任意永久目录；
2. 打开 `edge://extensions/`，开左下角「开发人员模式」；
3. 点「加载解压缩的扩展」，选解压出来的文件夹；
4. 打开任意 x.com 帖子，视频右上角出现「⬇ 下载视频」；或点工具栏的扩展图标打开弹窗。

> 注意：解压缩加载的扩展指向文件路径，目录别删/别改名，否则扩展失效。
> `dist/*.crx` 为签名打包件（私钥 `*.pem` 请自行保管，可决定扩展 ID），部分浏览器版本可能只允许商店来源的 crx，用 zip 解压加载最稳。

### 使用

- 帖子页 / 时间线：视频右上角「⬇ 下载视频」→ 自动按默认画质下载该帖全部视频。
- 弹窗：列出本页检测到的视频帖子，每条可选画质（最高 / 4K / 1080p / 720p / 480p）点「下载」，或直接粘贴链接解析。
- 下载位置：`下载/X视频/`，文件名 `作者_帖子ID_清晰度.mp4`（多视频带 `_p1/_p2`，引用帖的视频标 `q-来源ID`）。
- 设置：默认画质、子文件夹名。

## 命令行 xvd

需要 Node ≥ 20，零依赖。

```bash
node bin/xvd.js https://x.com/SpaceX/status/2123997911696429540          # 最高画质 → ~/Downloads/X视频
node bin/xvd.js 2123997911696429540 -q 1080 -o ~/Downloads              # 选 1080p 档
node bin/xvd.js <链接> --list      # 只列各档画质与体积
node bin/xvd.js <链接> --json      # 只解析：输出全部直链 JSON
```

选项：`-q/--quality best|2160|1080|720|480|1080p`、`-o/--out`、`-n/--name`、`--force`、`--no-resume`。
支持断点续传（`.part` 文件保留，重跑续传）。

## 批量下载「喜欢的历史」：xvd-likes

把 `https://x.com/i/history/likes` 里的**所有视频**逐个下载到 `~/Downloads/X视频`（默认画质 best）。
这个页面是滚动逐渐加载的，脚本直接用登录态翻 GraphQL 的 cursor 分页（不需要打开浏览器滚动）。

```bash
node bin/xvd-likes.js                # 扫描 + 下载缺的（默认 ~/Downloads/X视频）
node bin/xvd-likes.js --scan        # 只扫描、统计，不下载
node bin/xvd-likes.js --status      # 看当前进度（--json 输出 JSON）
node bin/xvd-likes.js -q 1080 -c 3  # 指定画质 / 并发数
```

- **登录态**：需要本机 Edge / Chrome / Chromium 已经在 x.com 登录。脚本只读浏览器 `Cookies` 库里
  x.com 的 `auth_token` / `ct0`（macOS 钥匙串解密，不落盘）；也可以用 `--cookies <文件>` 手动给
  `[{name,value}]`。`userId` 取自 cookie 里的 `twid`，不需要自己填。
- **跳过已下载**：目标文件已存在（同名）→ 跳过；或存在「不同名、同样大小、前 64KB 完全一致」
  的文件 → 视为同内容跳过。每次运行都会重新扫描当前喜欢列表，新点赞的视频下次运行时才会出现。
- **断点续传**：下载中写到 `<file>.part`，重跑自动带 Range 续传。状态与日志在 `~/.xvd/`
  （`likes-state.json` / `likes-download.log`）。
- **注意**：xvd-likes 用 `node:sqlite` 读浏览器 cookie 库，需要 Node ≥ 22.5；`queryId`（Likes
  查询 `T3d9dQSqYsXq277yhUgNJQ`）写死在 `lib/likes.js`，X 改版后需要更新。
- **`fetch failed` 排查**：脚本默认 IPv4 优先（`dns.setDefaultResultOrder('ipv4first')`）。遇到过本机
  IPv6 到 `video.twimg.com` 被 reset（`curl -6` 报 Connection reset by peer），Node fetch 也会
  `fetch failed`（ECONNRESET），而 `curl -4` 正常；强制 IPv4 优先即可恢复。错误信息现在会带上
  cause 的错误码（如 `read ECONNRESET`）。

## 开发 / 测试

```bash
node --test 'tests/*.test.js'
bash build.sh          # 重新打 zip + crx 到 dist/
```

## 已知限制

- `xvd-likes` 的 Likes GraphQL `queryId` 写死（`T3d9dQSqYsXq277yhUgNJQ`）；X 发版轮换后需要更新。
- `xvd-likes` 只读取「喜欢的历史」时间线当前页面上能取到的点赞（翻完所有 cursor），不做实时监听。
- X 改接口是常事：`queryId` 有自动探测兜底，若 X 改了 `TweetResultByRestId` 的响应结构则需要更新 `parseTweetResult`。
- 直播回放（card broadcast 类帖子）不在支持范围，会提示「没有可下载的视频」。
- 年龄限制 / 敏感内容帖：只有扩展 + 浏览器已登录 X 才能下；CLI 不支持。
- 被作者设为仅关注者可见 / 已删除 / 被封的帖，登录态也拿不到，会如实提示。
- 仅下载帖子自身与引用帖的视频；文本、图片不处理。
- 仅限下载你有权保存的内容，请尊重作者版权与 X 的服务条款。
