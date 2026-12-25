# 首次安装与多 Profile 规划指南

在 `pw-chrome doctor` 返回 `NOT_READY`，或需要首次安装 **PW Browser Bridge**、规划多 Chrome Profile、安装 `~/.local/bin/pw-chrome` 时阅读本页。下文 `$S` 表示本 Skill 的 `scripts/` 目录绝对路径，未安装 launcher 时均可用 `node "$S/pw-chrome.mjs"` 替代 `pw-chrome`。

配置文件路径：`~/.config/playwright-chrome/config.json`（若该文件已存在，例如由 dotfiles 托管，`pw-chrome configure` 默认将本地覆盖写入同目录 `config.local.json`，不改动托管文件）。

> **无需配置任何 Agent Hook**：临时标签页的到期自动清理、来源归属展示以及 `Keep` / `+15m` / `Close Group` 交互控制已全部内置在 **PW Browser Bridge** 扩展（v0.2.0+）中，跨 Antigravity、Claude Code、Codex 与纯终端开箱即用，零配置侵入。

## Step 1：体检与安装基础依赖

```bash
node "$S/pw-chrome.mjs" doctor
```

仅需 **Node.js 18+** 与 **`@playwright/cli`**（作为 CDP 命令执行端，无需 `tokens.env`、Python 或 `jq`）：

```bash
npm install -g @playwright/cli@latest
```

## Step 2：规划多 Chrome Profile（推荐）

如果 `doctor` 显示本机只有 `Default` 一个 Profile，建议先在 Chrome 右上角头像 → **添加** 新建独立 Profile：

- **个人日常（`Default`）**：加入 `protected_profiles`，默认不安装桥接扩展，实现物理与护栏双重隔离。
- **工作 / 测试账号（如 `Work`、`P1`、`P2`）**：每个常用登录态一个独立 Profile，互不串 Cookie，支持并发控制。

## Step 3：注册本地 Native Messaging Host 并安装 PW Browser Bridge 扩展

> **PW Browser Bridge** 扩展不随 Skill 打包分发；请按下方任一方式从 Chrome Web Store 或 GitHub 仓库获取。

### 3.1 注册本地 Native Messaging Host（全自动，全平台仅执行一次）

```bash
node "$S/pw-chrome.mjs" bridge install
```

该命令会自动注册 Chrome/Edge Native Messaging Host（`io.mingmxren.pw_chrome`），同时放行 Chrome Web Store 正式 ID（`pnodennfpmfbcaehhnahdhaclfbpngpi`）与源码未打包开发 ID（`fenjhgogkgnknjekldebkpnfigceebkf`）。

### 3.2 在目标 Chrome Profile 中安装扩展（每个 Profile 仅一次）

- **方式 A（推荐，Chrome Web Store 正式版）**：
  在目标 Chrome Profile 中打开商店页点 **添加至 Chrome**：
  https://chromewebstore.google.com/detail/pnodennfpmfbcaehhnahdhaclfbpngpi
- **方式 B（GitHub 下载未打包版 / 离线或开发态）**：
  1. 从 GitHub Releases 下载并解压未打包扩展包（或 clone 仓库取根目录 `extension/`）：
     - Releases：https://github.com/mingmxren/pw-chrome/releases
     - 源码目录：https://github.com/mingmxren/pw-chrome/tree/main/extension
  2. 在目标 Chrome Profile 打开 `chrome://extensions`
  3. 开启右上角 **开发者模式** → 点击 **加载未打包的扩展程序**，选择解压后的 `extension/` 目录
  > 若当前 Agent 具备本机 GUI 操控能力且经用户授权，可由 Agent 代为在目标非受保护 Profile 完成上述加载步骤。

### 3.3 验证零配置自动绑定

扩展通过当前 Profile 私有存储 WAL 探针自动识别自身所属 Profile，多 Profile 同时在线也零配置自动绑定：

```bash
node "$S/pw-chrome.mjs" bridge status
node "$S/pw-chrome.mjs" profiles
```

确认目标 Profile 显示 `BRIDGE=online`（或窗口关闭时显示 `BRIDGE=installed`，后续调用 `pw-chrome` 会自动拉起该 Profile）。

## Step 4：配置默认 Profile、保护护栏与默认 TTL

先预览，确认后加 `--write` 原子写入：

```bash
node "$S/pw-chrome.mjs" configure --default-profile Work --protect Default
node "$S/pw-chrome.mjs" configure --default-profile Work --protect Default --write
```

常用参数：`--browser msedge`、`--user-data-dir <dir>`、`--unprotect <name>`、`--temp-ttl 15m`、`--keep-ttl 30m`（设为 `0` 可禁用对应自动超时）。

## Step 5：可选——安装 `~/.local/bin/pw-chrome` launcher

```bash
node "$S/pw-chrome.mjs" install
```

写入带 `# pw-chrome-launcher-v1` 标记的 `0755` shim（目标已存在非本 Skill 文件时 fail-closed 拒绝覆盖）；卸载用 `node "$S/pw-chrome.mjs" uninstall`。

## Step 6：冒烟验收

```bash
pw-chrome tabs <profile>
pw-chrome run <profile> --session=setup-smoke --label='安装验收' goto 'https://example.com/'
pw-chrome sessions
pw-chrome detach <profile> --session=setup-smoke --close-tabs
pw-chrome doctor
```
