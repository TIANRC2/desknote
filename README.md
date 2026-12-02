# 图文便笺 / Desknote

一个 Windows 桌面轻量记事本：写文字，往正文里贴图，把选中的文字和图片复制到剪贴板，或把最近复制的内容投到其他窗口。

- 单篇便笺，打开就能写；用 `Ctrl+S` / `Ctrl+O` 保存和打开本地 HTML 文件。
- 图片是正文中的行内缩略图，不是图库；点开可查看大图、缩放和手写标注，也可以框选、`Ctrl/Shift` 点选多图。
- 原生 Win32 剪贴板支持多图文件列表，方便一次投进聊天窗口。
- 全局快捷键、剪贴板浮层、托盘常驻：不必一直停留在便笺窗口。

设计说明见 [design.md](design.md)。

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

## 使用

- 编辑区铺满窗口，直接输入；`Ctrl+V` 或拖入图片，图片按 200 px 缩略图混排在文字里。
- 单击图片打开大图：滚轮或右上角按钮缩放，拖动平移，`Esc` 或右上角关闭；点左上角铅笔进入标注，画完点对勾把标注合成进图片。
- `Ctrl+单击` 加选/取消图片，`Shift+单击` 连续加选；拖框可选中文字和覆盖到的图片。
- `Ctrl+C` 或右键「复制」写入系统剪贴板；全局复制快捷键还会把内容记入剪贴板历史。
- 全局粘贴快捷键把最近一次复制依次投到当前窗口：先发图片文件列表，再发文字。
- 打开剪贴栏快捷键弹出无焦点浮层；点条目即投给呼出前的窗口，点外面收起，浮层可拖动和缩放。
- 设置中可改三个全局快捷键、关闭窗口时后台运行或退出、指定新便笺的默认保存目录。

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
| `CF_HDROP` | 按顺序导出的图片临时文件 | 微信、飞书、Slack 等按文件附件接收多图 |
| `CF_HTML` | 选区 HTML；图片改为 `%TEMP%\desknote-clip\` 下的本地文件 | 富文本目标 |
| `CF_UNICODETEXT` | 选区纯文字 | 普通输入框 |

多图时不写位图，避免只认位图的应用抓走一张。临时目录每次复制重建。聊天软件是否把文字和图片放进同一条消息由目标应用决定；网页调试版没有原生多图剪贴板。

## 项目结构

- `app/src/App.tsx` — 工具栏、查找、设置入口、保存提示。
- `app/src/Editor.tsx`、`extensions.ts` — Tiptap 编辑器、图片节点与多选。
- `app/src/ClipboardWindow.tsx` — 剪贴板浮层界面。
- `app/src-tauri/src/clipboard.rs` — 系统剪贴板格式与临时文件。
- `app/src-tauri/src/deliver.rs` — 全局热键、剪贴板历史与模拟粘贴。
- `app/src-tauri/src/panel.rs`、`hud.rs` — 无焦点浮层与状态提示窗口。

## 测试

```powershell
cd app/src-tauri
cargo test
cargo test -- --ignored   # 真实写系统剪贴板，会覆盖当前剪贴板
```

## 限制

- 仅 Windows；macOS 需要另写 `NSPasteboard` 多文件实现。
- 便笺保存为单个 HTML 文件，不是笔记库；没有账号、同步或 Markdown。
- 图片以 data URI 原样存进文档，不压缩；图片多了文件会变大。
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
