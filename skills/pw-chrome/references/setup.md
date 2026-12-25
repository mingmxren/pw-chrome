# 首次配置、多 Profile 规划与 Stop Hook 指南

在 `pw-chrome doctor` 返回 `NOT_READY`，或需要首次配置、规划多 Chrome Profile、安装 `~/.local/bin/pw-chrome` 或配置 `Stop` 自动清理 Hook 时阅读本页。下文 `$S` 表示本 Skill 的 `scripts/` 绝对路径，未安装 launcher 时均可用 `node "$S/pw-chrome.mjs"` 替代 `pw-chrome`。

配置文件路径：`~/.config/playwright-chrome/config.json`（若该文件已由 dotfiles 托管，`pw-chrome configure` 默认写入同目录 `config.local.json` 覆盖，不改动托管文件）；Token 文件：`~/.config/playwright-chrome/tokens.env`（`0600`）。

## Step 1：只读体检与安装依赖

```bash
node "$S/pw-chrome.mjs" doctor
```

仅需 **Node.js 18+** 与 **`@playwright/cli`**（不再需要 `jq` 或 Python）：

```bash
npm install -g @playwright/cli@latest
```

## Step 2：规划多 Chrome Profile（推荐）

如果 `doctor` 显示本机只有 `Default` 一个 Profile，建议先在 Chrome 右上角头像 → **添加** 新建独立 Profile：

- **个人日常（`Default`）**：不装 Playwright Extension 并加入 `protected_profiles`，物理与护栏双重隔离。
- **工作 / 测试（如 `Work`、`Acc1`、`Acc2`）**：每个常用身份一个独立 Profile，持久化各自登录态与 Cookie，避免反复切号串号。

## Step 3：选择一种浏览器连接驱动（二选一，或双装互补）

### 方案 A（推荐）：安装内置 Native Messaging Bridge（免 `tokens.env`、永久免弹窗 + 接管已有 Tab）

内置极简零混淆 MV3 扩展（`extension/`，仅需 `debugger` / `tabs` / `tabGroups` / `storage` / `nativeMessaging` 权限，无 `<all_urls>`）：

1. 一键部署本地扩展目录并注册 Chrome Native Messaging Host（固定扩展 ID `fenjhgogkgnknjekldebkpnfigceebkf`）：
   ```bash
   node "$S/pw-chrome.mjs" bridge install
   ```
2. 在目标 Chrome Profile 中完成一次性 UI 加载（Chrome 137+ 移除了正式版 `--load-extension`，每个需要控制的 Profile 仅需操作一次）：
   - 打开 `chrome://extensions`
   - 开启右上角 **开发者模式**
   - 点击 **加载已解压的扩展程序**，选择 `~/.local/share/pw-chrome/extension`（可通过 `pw-chrome bridge path` 查看）
3. 校验在线状态（首次加载单个 Profile 时会自动绑定，多 Profile 同时加载可用 `pw-chrome bridge bind <profile>` 或在扩展弹窗中切换）：
   ```bash
   node "$S/pw-chrome.mjs" bridge status
   node "$S/pw-chrome.mjs" tabs <profile>
   ```

### 方案 B（零开发者模式 / 企业禁未打包扩展时）：安装微软官方 Playwright Extension 并录入 Token

1. 在允许被 Agent 控制的 Chrome/Edge Profile 中安装官方 **Playwright Extension**（`mmlmfjhmonkocbjadbfplnigmagldckm`）：
   https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm
2. 初始化 `0600` 权限的 `tokens.env`（幂等，保留已有 Token）：
   ```bash
   node "$S/pw-chrome.mjs" init
   ```
3. **安全红线：切勿把 Token 发进对话。** 请用户点击 Chrome 工具栏 Playwright Extension 复制 Token，自行粘贴到 `~/.config/playwright-chrome/tokens.env` 对应行后，运行只读校验：
   ```bash
   node "$S/pw-chrome.mjs" profiles
   ```
   确认目标 Profile 显示 `EXT=yes`、`TOKEN=set`。

## Step 4：配置默认 Profile 与保护护栏

先预览，确认后加 `--write` 原子写入：

```bash
node "$S/pw-chrome.mjs" configure --default-profile Work --protect Default
node "$S/pw-chrome.mjs" configure --default-profile Work --protect Default --write
```

常用参数：`--browser msedge`、`--unprotect <name>`、`--allow-all-tabs true|false`、`--idle-timeout <ms>`。

### 可选：开启 Chrome 原生远程调试（All-Tabs 模式）

1. 在浏览器打开 `chrome://inspect/#remote-debugging`（Edge 为 `edge://inspect/#remote-debugging`），勾选 **Allow remote debugging for this browser instance**。
2. 运行 `pw-chrome doctor`，确认 `all-tabs (CDP): available`。
3. 首次执行 `pw-chrome tabs --allow-protected` 时 Chrome 会弹一次「允许远程调试吗？」，点击允许后由本地 Broker 保活长连，后续不再重复弹窗。

## Step 5：可选——安装命令与配置 `Stop` 自动清理 Hook

### 5.1 安装 `~/.local/bin/pw-chrome` launcher

```bash
node "$S/pw-chrome.mjs" install
```

写入带 `# pw-chrome-launcher-v1` 标记的 `0755` shim（目标已存在非本 Skill 文件时 fail-closed 不覆盖）；卸载用 `node "$S/pw-chrome.mjs" uninstall`。

### 5.2 按当前 Agent 按需配置 `Stop` 自动清理 Hook

`pw-chrome` 运行时会只检测**当前活跃 Agent**（Antigravity / Claude Code / Codex）是否已配置 `Stop` Hook：
- `pw-chrome doctor` 仅报告当前活跃 Agent 的 `stop_hook (<runtime>): installed | missing`。
- 首次冷启动 Session 连接若发现当前 Agent 缺失 Hook，会在 stderr 打印一次提示（同一会话不重复刷屏；可用 `PW_CHROME_NO_HOOK_HINT=1` 静音）。

仅在用户确认后修改**当前活跃 runtime** 的 Hook 配置（绝不改动其他 Agent 配置），用 `PW_CHROME_HOOK_ID=pw-chrome-stop-v1` 做幂等标识（修改前先备份），**始终通过 `node` 调用**：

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
  未配置 `Stop` Hook 或未注入会话 ID 环境变量的 runtime 下，默认临时会话也已通过 `PLAYWRIGHT_MCP_CLOSE_TABS_ON_DISCONNECT=1` 保证在 `detach` / `idle_timeout_ms` 到期断开时清空整组标签页。

## Step 6：冒烟验收

```bash
pw-chrome run <ready-profile> --session=setup-smoke goto about:blank
pw-chrome run <ready-profile> --session=setup-smoke tab-list
pw-chrome detach <ready-profile> --session=setup-smoke --close-tabs
pw-chrome doctor
```
