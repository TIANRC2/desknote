# 图文便笺 / Desknote

给聊天窗口、工单或 harness 发一条带附件的消息时，附件往往只能一张张地挑、一个个地贴，输入框里也存不住“这次要发的东西”：三张截图、两份日志、一段说明，散在桌面和不同的会话里，发之前总要重新翻一遍。

Desknote 是一个 Windows 单篇便笺：把这次要发的内容先放在一处——说明文字、截图、任意文件——按问题分段保存；选好后 `Ctrl+C` 一次复制，再到目标窗口 `Ctrl+V` 粘贴。目标窗口只需要一个输入框，不必在会话里存草稿。

![便笺里混排的文字、截图和附件](docs/screenshots/editor.png)

## 它解决什么

- **一条消息要带多种附件**：截图、日志、PDF、表格可以混排在同一篇便笺里，按问题分段，发的时候一目了然。
- **输入框存不住东西**：很多聊天窗口、工单页和 harness 只有一个新建会话的输入框，关掉就没了；便笺常驻托盘，内容保存在本地 HTML 文件里。
- **一次复制到位**：文字、多张图片和文件一起写进系统剪贴板；粘贴时图片和附件按文件投递，文件名保留。
- **不用来回切换**：全局快捷键把最近一次复制直接投到当前窗口，剪贴栏浮层还能唤出最近 5 条历史。

## 使用

- 编辑区铺满窗口，直接输入；`Ctrl+V` 或拖入图片，图片按 200 px 缩略图混排在文字里。
- 拖入或粘贴其他文件（docx、xlsx、pdf、pptx、md、sh 等），正文里显示文件名卡片；卡片可以随文字一起复制。
- 单击图片打开大图：滚轮或右上角按钮缩放，拖动平移，`Esc` 或右上角关闭；点左上角铅笔进入标注，画完点对勾把标注合成进图片。

![查看大图、缩放和手写标注](docs/screenshots/annotate.png)

- `Ctrl+单击` 加选/取消图片，`Shift+单击` 连续加选；拖框可选中文字和覆盖到的图片。
- `Ctrl+C` 或右键「复制」写入系统剪贴板；全局复制快捷键还会把内容记入剪贴板历史。
- 全局粘贴快捷键把最近一次复制依次投到当前窗口：先发图片文件列表，再发文字。
- 打开剪贴栏快捷键弹出无焦点浮层；点条目即投给呼出前的窗口，点外面收起，浮层可拖动和缩放。
- `Ctrl+S` / `Ctrl+O` 保存和打开本地 HTML 便笺；设置中可改三个全局快捷键、关闭窗口时后台运行或退出、指定新便笺的默认保存目录、修改附件缓存位置，并手动清理无引用附件。

### 快捷键

| 快捷键 | 作用 |
| --- | --- |
| `Ctrl+S` / `Ctrl+O` | 保存 / 打开 HTML 便笺 |
| `Ctrl+F` | 查找；`Enter` 下一个，`Shift+Enter` 上一个，`Esc` 关闭 |
| `Ctrl+C` / `Ctrl+A` / `Ctrl+V` | 复制 / 全选 / 粘贴 |
| `Ctrl+B` / `Ctrl+I` | 加粗 / 斜体 |
| `Ctrl+Z` / `Ctrl+Shift+Z` | 撤销 / 重做 |
| `Ctrl+滚轮` / `Ctrl+=` / `Ctrl+-` / `Ctrl+0` | 缩放 / 恢复 100% |
| `Ctrl+Alt+Shift+C` | 在便笺中复制并记入剪贴板历史 |
| `Ctrl+Alt+Shift+V` | 粘贴最近一条到当前窗口 |
| `Ctrl+Alt+Shift+B` | 打开 / 关闭剪贴栏 |

三个全局快捷键可在设置中重录；录制时全局热键会临时暂停。

## 剪贴板

桌面版一次复制可同时写入：

| 格式 | 内容 | 用途 |
| --- | --- | --- |
| `CF_HDROP` | 按顺序导出的图片和附件临时文件（附件保留原文件名） | 微信、飞书、Slack 等按文件附件接收 |
| `CF_HTML` | 选区 HTML；图片改为 `%TEMP%\desknote-clip\` 下的本地文件 | 富文本目标 |
| `CF_UNICODETEXT` | 选区纯文字 | 普通输入框 |

多图时不写位图，避免只认位图的应用抓走一张。图片和附件临时文件每次复制重建；附件本体另有一份按内容去重的缓存，复制时按原文件名从缓存复制到临时目录。聊天软件是否把文字和图片放进同一条消息由目标应用决定；网页调试版没有原生多图剪贴板。

## 附件缓存

- 附件默认存进 `%LOCALAPPDATA%\com.desknote.app\files\`，文件名是内容哈希；相同内容的文件只存一份，便笺 HTML 里只记内容键和显示名。
- 设置里可以改附件缓存位置。切换时先把已有缓存复制到新位置，成功后再切换并清掉旧文件；失败则保持原位置。
- `attachments.json` 记录每篇便笺引用了哪些附件、各引用几次。它始终留在应用数据目录，不随缓存位置移动。重复保存同一篇便笺不会重复计数；便笺里多一处引用，或另一篇便笺也用了它，引用数才加 1。
- 保存和打开便笺时更新引用；退出应用时先去掉已经不存在的便笺，再删除引用数为 0 的缓存。
- 设置里的「立即清理」可以随时删除无引用附件；当前编辑器里还没保存的附件、剪贴板历史，以及最近 5 分钟导入的文件会保留。
- 删除缓存只在退出时进行，不在每次保存时进行，这样删掉附件后按 `Ctrl+Z` 撤销、再保存，文件还在。
- 移动或重命名便笺文件后，要在应用里重新打开一次；否则旧路径的引用会在退出时被清掉。

## 运行

桌面版仅支持 Windows 10/11，要求系统 WebView2（Windows 11 自带）。

```powershell
cd app
npm install
npm start        # tauri dev；同时启动 Vite 和桌面窗口
```

单独跑前端只能用于调试，浏览器无法写系统多图剪贴板：

```powershell
cd app
npm run dev
```

检查与构建：

```powershell
cd app
npm run lint
npm run build
npm run tauri -- build        # 生成安装包
```

## 项目结构

- `app/src/App.tsx` — 工具栏、查找、设置入口、保存提示。
- `app/src/Editor.tsx`、`extensions.ts` — Tiptap 编辑器、图片节点与多选。
- `app/src/ClipboardWindow.tsx` — 剪贴板浮层界面。
- `app/src-tauri/src/clipboard.rs` — 系统剪贴板格式与临时图片。
- `app/src-tauri/src/attachments.rs` — 附件内容缓存、引用计数与清理。
- `app/src-tauri/src/deliver.rs` — 全局热键、剪贴板历史与模拟粘贴。
- `app/src-tauri/src/panel.rs`、`hud.rs` — 无焦点浮层与状态提示窗口。

设计说明见 [design.md](design.md)。

## 测试

```powershell
cd app/src-tauri
cargo test
cargo test -- --ignored   # 真实写系统剪贴板，会覆盖当前剪贴板
```

## 限制

- 仅 Windows；macOS 需要另写 `NSPasteboard` 多文件实现。
- 便笺保存为单个 HTML 文件，不是笔记库；没有账号、同步或 Markdown。
- 图片以 data URI 原样存进文档，不压缩；图片多了文件会明显变大。
- 附件缓存在应用数据目录或设置里指定的位置，便笺 HTML 只存内容键：换电脑或单独分享 HTML 时附件不会跟着走。单个附件上限 50 MB。
- 附件清理依赖 `attachments.json`；不要手动删除这个文件，否则应用无法知道哪些便笺还在引用缓存。
- 设置存放在浏览器 `localStorage`；清除应用数据会丢失快捷键、保存目录等设置。

## 发布与更新

应用启动时静默检查 GitHub Releases 上的 `latest.json`，有新版本就下载安装，下次启动生效。

发布流程：

1. 改 `app/src-tauri/tauri.conf.json` 和 `app/src-tauri/Cargo.toml` 的版本号。
2. 提交后打 tag 并推送：`git tag v0.2.0`、`git push origin v0.2.0`。
3. GitHub Actions（`.github/workflows/release.yml`）在 `windows-latest` 上构建 NSIS 安装包和更新包，生成 `latest.json` 并发布 Release。

仓库 Secrets 需要 `TAURI_SIGNING_PRIVATE_KEY`，内容是 `tauri signer generate` 生成的私钥（本机在 `%USERPROFILE%\.tauri\desknote.key`）。私钥丢了就无法再给已安装的版本推送更新，务必备份。

本地构建安装包也要带上私钥，否则 `createUpdaterArtifacts` 会报错：

```powershell
$env:TAURI_SIGNING_PRIVATE_KEY = Get-Content "$env:USERPROFILE\.tauri\desknote.key" -Raw
npm run tauri -- build
```
