# 图文便笺 / Desknote

一个独立的 Windows 轻量记事本。先写字，再往正文里贴图；图片以缩略图（一行三张）混排在文字里。多图选择和复制是编辑能力，不是图库浏览。

不做：图片管理器、富文本排版工具、聊天客户端、笔记库。

这是设计稿 [../preview.html](../preview.html) 的实现；实现中图片已改为行内缩略图。设计说明见 [../design.md](../design.md)。

## 直接运行

```
src-tauri/target/release/desknote.exe
```

免安装。Windows 10/11 自带 WebView2；不需要 Node、Rust 或网络。

## 使用

- 整个编辑区铺满窗口，点击任意空白处都能开始写；左右只留 40 px 呼吸边距。
- 直接打字；`Ctrl+V` 粘贴图片，或把图片拖进来。图片是 200 px 的缩略图，混排在正文里，一行可以放多张。
- **单击图片行**：只放置文字光标，不选中图片；可以继续在那一行写。
- **Ctrl+单击** 图片：加选或取消单张；**Shift+单击**：从上一张图片扩展到当前，继续加选。
- **拖动框选**：从空白处、图片上或文字上按一下再拖，拖出选框，覆盖到的图片和文字一起选中。
- `Ctrl+A` 全选。
- `Ctrl+C` 或右键「复制」；**没有提示、不弹窗**。
- 框选的文字 + 图片会一起复制；只用 Ctrl/Shift 选的图片不带文字。
- 标题栏右侧可以开关自动换行、调整缩放。
- 单篇便笺；500 ms 自动保存到本地 IndexedDB，没有保存按钮。

## 快捷键

| 快捷键 | 作用 |
| --- | --- |
| `Ctrl+滚轮` / `Ctrl+=` / `Ctrl+-` | 缩放正文 |
| `Ctrl+0` | 缩放回 100% |
| `Ctrl+F` | 打开查找；`Enter` 下一个，`Shift+Enter` 上一个，`Esc` 关闭 |
| `Shift+Enter` | 段内软换行（不产生新段落） |
| `Ctrl+Z` / `Ctrl+Shift+Z` 或 `Ctrl+Y` | 撤销 / 重做 |
| `Ctrl+A` / `Ctrl+C` / `Ctrl+V` | 全选 / 复制 / 粘贴 |
| `Ctrl+B` / `Ctrl+I` | 加粗 / 斜体 |

## 剪贴板

一次复制同时写入：

| 格式 | 用途 |
| --- | --- |
| `CF_HDROP` | 微信 / 飞书 / Slack / 资源管理器：多张图片按顺序作为文件 |
| `CF_HTML` | Notion / 飞书文档 / 邮件：图文混排 |
| `CF_UNICODETEXT` | 纯文字 |

- 多图时**不写位图**，避免某些聊天软件只取第一张。
- 复制全程静默，没有 toast。
- 临时图片在 `%TEMP%\desknote-clip\`，每次复制重建。
- 已用 Tauri 内的真实复制 + PowerShell 验证：剪贴板同时拿到两个 PNG 文件路径、HTML Format 和 UnicodeText。
- **尚未逐个验证**微信 / 飞书 / Slack 客户端本身：聊天软件通常把文件列表作为多个附件；文字能否和图片作为同一条消息，由目标应用决定。富文本目标（Notion / 飞书文档）才是真正的图文混排。
- 纯网页调试版只能复制文字和 HTML，不能写文件列表；产品以桌面版为准。

## 开发

```bash
npm install
npm start            # tauri dev，自带 Vite
npm run dev          # 只跑网页版（无原生多图剪贴板）
npm run build        # 前端类型检查 + 构建
npm run tauri -- build --no-bundle
```

技术栈：React 19 + TypeScript + Vite + Tiptap 3（ProseMirror）+ Tauri 2；Rust 直接调 Win32 剪贴板。

关键文件：

- `src/App.tsx` — 标题栏、状态栏、右键菜单、自动保存
- `src/Editor.tsx` — Tiptap、图片粘贴/拖入、Ctrl+A、复制拦截
- `src/extensions.ts` — 图片节点视图、选区覆盖图片的高亮
- `src/clipboard.ts` — 选区序列化；Tauri `copy_selection`
- `src-tauri/src/clipboard.rs` — CF_HDROP / CF_HTML / CF_UNICODETEXT

## 限制

- 仅 Windows。macOS 需要另写 `NSPasteboard` 多文件实现。
- 单篇便笺，没有多篇、账号、云同步、Markdown。
- 图片以 data URI 存在文档里，单图长边上限 2000 px；大量图片会让文档变大。
- 应用数据在 `%LOCALAPPDATA%\com.desknote.app`，删掉会清空便笺。

## 测试

```bash
cd src-tauri
cargo test                          # HTML 头、DROPFILES 结构
cargo test -- --ignored             # 真实写系统剪贴板并检查格式
```

`cargo test -- --ignored` 会覆盖当前剪贴板。
