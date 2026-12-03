# Desknote 开发与发布

## 运行环境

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

## 测试

```powershell
cd app/src-tauri
cargo test
cargo test -- --ignored   # 真实写系统剪贴板，会覆盖当前剪贴板
```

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
