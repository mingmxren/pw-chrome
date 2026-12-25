# 首次安装、多 Profile 规划与 Stop Hook 指南

在 `pw-chrome doctor` 返回 `NOT_READY`，或需要首次安装 **PW Browser Bridge**、规划多 Chrome Profile、安装 `~/.local/bin/pw-chrome` 或配置 `Stop` 自动清理 Hook 时阅读本页。下文 `$S` 表示本 Skill 的 `scripts/` 目录绝对路径，未安装 launcher 时均可用 `node "$S/pw-chrome.mjs"` 替代 `pw-chrome`。

配置文件路径：`~/.config/playwright-chrome/config.json`（若该文件已存在，例如由 dotfiles 托管，`pw-chrome configure` 默认将本地覆盖写入同目录 `config.local.json`，不改动托管文件）。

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

## Step 4：配置默认 Profile 与保护护栏

先预览，确认后加 `--write` 原子写入：

```bash
node "$S/pw-chrome.mjs" configure --default-profile Work --protect Default
node "$S/pw-chrome.mjs" configure --default-profile Work --protect Default --write
```

常用参数：`--browser msedge`、`--user-data-dir <dir>`、`--unprotect <name>`、`--idle-timeout <ms>`。

## Step 5：可选——安装命令与配置 `Stop` 自动清理 Hook

### 5.1 安装 `~/.local/bin/pw-chrome` launcher

```bash
node "$S/pw-chrome.mjs" install
```

写入带 `# pw-chrome-launcher-v1` 标记的 `0755` shim（目标已存在非本 Skill 文件时 fail-closed 拒绝覆盖）；卸载用 `node "$S/pw-chrome.mjs" uninstall`。

### 5.2 按当前活跃 Agent 按需配置 `Stop` 自动清理 Hook

`pw-chrome` 仅针对**当前活跃 Agent**（Antigravity / Claude Code / Codex）检测 `Stop` Hook 状态。仅在用户确认后修改**当前活跃 runtime** 的配置（绝不改动其他 Agent），用 `PW_CHROME_HOOK_ID=pw-chrome-stop-v1` 做幂等标识（修改前先备份），**始终通过 `node` 调用**：

- **Antigravity**（`~/.gemini/config/hooks.json`，输出 `{"decision":"allow"}`）：
  ```bash
  PW_CHROME_HOOK_ID=pw-chrome-stop-v1 node '<abs-scripts-dir>/pw-chrome.mjs' stop-hook --runtime antigravity
  ```
- **Claude Code**（`~/.claude/settings.json` 的 `hooks.Stop`，输出 `{}`）：
  ```bash
  PW_CHROME_HOOK_ID=pw-chrome-stop-v1 node '<abs-scripts-dir>/pw-chrome.mjs' stop-hook --runtime claude
  ```
- **Codex**（`~/.codex/hooks.json` 的 `hooks.Stop` 或 `~/.codex/config.toml` 的 `[[hooks.Stop]]`，输出 `{}`）：
  ```bash
  PW_CHROME_HOOK_ID=pw-chrome-stop-v1 node '<abs-scripts-dir>/pw-chrome.mjs' stop-hook --runtime codex
  ```
- 冒烟验证：
  ```bash
  printf '{"conversationId":"smoke-none","fullyIdle":true}\n' | node "$S/pw-chrome.mjs" stop-hook --runtime antigravity
  ```

## Step 6：冒烟验收

```bash
pw-chrome tabs <profile>
pw-chrome run <profile> --session=setup-smoke goto 'https://example.com/'
pw-chrome detach <profile> --session=setup-smoke --close-tabs
pw-chrome doctor
```
