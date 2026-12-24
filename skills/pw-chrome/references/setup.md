# 新用户配置引导与 Hook 设置

在 `python3 "$S/pw-chrome-setup.py" doctor` 返回 `NOT READY`，或用户要求首次配置、规划多 Chrome Profile、修改本地偏好/护栏、安装 `~/.local/bin/pw-chrome` 或配置当前 Agent 的 `Stop` Hook 时阅读本页。下文 `$S` 为本 Skill 的 `scripts/` 绝对路径。

配置按以下顺序依次覆盖（均支持与既有 dotfiles 共存）：
1. 内置便携默认值（`browser: "chrome"`、`background: true`、`session_scope: "auto"`、`suppress_beforeunload: true`、`close_popups: true`、`idle_timeout_ms: 3600000`、`protected_profiles: []`）
2. `~/.config/playwright-chrome/config.json`（可选，供外部/dotfiles 托管；本 Skill 不写入该文件）
3. `~/.config/playwright-chrome/config.local.json`（本机配置，由 `pw-chrome-setup.py configure` 原子维护）
4. 环境变量（`PW_CHROME_*`）与 CLI 参数

## Step 0：先做只读体检

```bash
python3 "$S/pw-chrome-setup.py" doctor
```

仅处理报告中缺失或未就绪的项目；已满足的步骤直接跳过。

## Step 1：规划与创建多个 Chrome Profile（强烈推荐）

如果 `doctor` 显示本机只有 1 个 Chrome Profile（通常是 `Default`），或用户把个人日常浏览与工作/测试混在同一个 Profile 里，**先向用户建议开启多个 Chrome Profile**，再决定在哪些 Profile 上安装扩展：

### 为什么推荐多 Profile

1. **个人与自动化彻底隔离**：把日常主力个人 Profile（如 `Default`）留给个人浏览、网银与私人邮箱，不装 Playwright Extension 并加入 `protected_profiles`，双重防止 agent 误操作或个人 Cookie 污染测试。
2. **独立工作 / 内网 Profile**：单独开一个工作 Profile（如 `Work` 或 `Test`）登录公司内网与 SSO，设为 `default_profile`，后续用 `@default` 或名称直接驱动，不打扰个人窗口。
3. **多测试账号免反复切换**：需要测多角色、多租户或多账号业务（如商家/买家、`Acc1`/`Acc2`）时，给每个高频测试账号开独立 Profile——各自持久保存登录态与 Cookie，互不串号，可按 Profile 配置不同 `session_colors` 一眼区分标签组，还能在同一任务中并发驱动多个账号。
4. **最小权限暴露面**：只在允许被 agent 控制的 Profile 里安装扩展和填写 Token；其余 Profile 物理隔离。

### 如何新建 Chrome Profile（人工操作，约 30 秒）

1. 打开 Chrome，点击窗口右上角的**个人资料头像** → 选择 **添加（Add）**。
2. 选择**不登录继续（Continue without an account）**，或登录对应工作/测试账号。
3. 起一个**简短英文名**（如 `Work`、`Test`、`Acc1`、`Acc2`），CLI 可直接按名称引用（中文等非 ASCII 名称也支持，默认 session 会回退到目录名如 `profile-2`）。
4. 若用户明确希望暂时只在现有 Profile 上试用，尊重用户选择并继续下一步，但仍建议为个人主力 Profile 配置好保护或尽早分离。

## Step 2：安装本机 CLI 依赖

按 `doctor` 结果补齐缺失项：

- **jq**（解析 Chrome `Local State` 与 JSON 配置）：
  - macOS：`brew install jq`
  - Debian/Ubuntu：`sudo apt-get install -y jq`
- **Node.js 18+**（提供 `node`、`npm` 与 `pw-helper.mjs` 运行环境）
- **`@playwright/cli`**（核心浏览器连接 CLI）：
  ```bash
  npm install -g @playwright/cli@latest
  ```
- **可选：安装官方 `playwright-cli` skill**（若需要完整子命令参考文档；未安装也可直接使用本 Skill 的 [automation-guide.md](automation-guide.md) 速查）：
  ```bash
  playwright-cli install --skills=agents --global
  ```

## Step 3：在目标 Chrome Profile 安装 Playwright Extension（人工操作）

在每个**允许被 agent 控制**的 Chrome/Edge Profile 窗口中，安装官方 **Playwright Extension**（ID：`mmlmfjhmonkocbjadbfplnigmagldckm`）：

- Chrome Web Store：https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm

提示用户：
- 仅在允许 agent 操作的 Profile 中安装（不想被控制的个人 Profile 可直接跳过）；
- 安装后建议点击地址栏右侧拼图图标，将 **Playwright Extension** 固定到工具栏，方便下一步复制 Token。

如果用户使用 Edge 或 Chrome Beta/Dev/Canary，后续在 Step 5 指定 `--browser msedge`（或 `chrome-beta` 等）。

## Step 4：生成 `tokens.env` 并由用户本机录入 Token

运行幂等初始化命令（不覆盖已有 Token，自动设为 `0600` 权限）：

```bash
bash "$S/pw-chrome" init
```

- 若某些目标 Profile 尚未装扩展但希望先生成占位行，可传 `--all`。
- **安全红线：严禁让用户把 Token 发到聊天里由 agent 代写。** 引导用户在本机自行完成：
  1. 在每个已装扩展的 Chrome Profile 中，点击工具栏 **Playwright Extension** 图标，复制 `PLAYWRIGHT_MCP_EXTENSION_TOKEN`。
  2. 在本地编辑器打开 `~/.config/playwright-chrome/tokens.env`，将 Token 粘贴到对应 `Profile名=` 之后并保存。
- 用户保存后，运行只读校验（绝不回显 Token 内容）：
  ```bash
  bash "$S/pw-chrome" profiles
  ```
  确认目标 Profile 均显示 `EXT=yes` 且 `TOKEN=set`。

## Step 5：配置默认 Profile、受保护护栏与配色

根据 `profiles` 输出，一次性向用户确认并固化本机偏好（不猜默认值，由用户确认后写入 `~/.config/playwright-chrome/config.local.json`）：

1. **`protected_profiles`**：哪些个人主力 Profile 需要默认禁止连接（强烈推荐把个人 `Default` 加入）。
2. **`default_profile`**：日常最常用的非受保护 Profile（供 `@default` 使用）。
3. **可选 `aliases` / `session_colors` / `browser`**：例如给多测试账号配别名或 Tab Group 颜色（`blue` / `green` / `orange` / `purple` / `cyan` / `pink` / `yellow` / `red` / `grey`；受保护 Profile 默认标红）。

先 `--dry-run` 预览，确认无误后写入并回读：

```bash
python3 "$S/pw-chrome-setup.py" configure \
  --default-profile '<confirmed-default>' \
  --protect '<personal-profile>' \
  --dry-run

python3 "$S/pw-chrome-setup.py" configure \
  --default-profile '<confirmed-default>' \
  --protect '<personal-profile>'

bash "$S/pw-chrome" config
```

常用补充参数：`--browser msedge`、`--alias work=Profile 1`、`--color Work=blue`、`--unprotect <name>`、`--set-protected <csv>`、`--clear-default-profile`、`--allow-all-tabs true|false`。

### 可选：开启浏览器原生远程调试（供 All-Tabs 模式操控全部已有标签页）

如果你除了按 Profile 隔离的 Session Tab Group 模式外，还希望用 `pw-chrome tabs` / `pw-chrome run @all` 直接查看和操控 Chrome 里**已打开的全部标签页**：

1. 在 Chrome 地址栏打开 `chrome://inspect/#remote-debugging`（Edge 为 `edge://inspect/#remote-debugging`）。
2. 勾选 **Allow remote debugging for this browser instance**。
3. 运行 `python3 "$S/pw-chrome-setup.py" doctor`，确认输出 `all-tabs (CDP): available (remote-debugging://chrome)`。
4. **安全提示**：浏览器远程调试会暴露该浏览器进程下**所有已打开 Profile 的标签页**（包括 `protected_profiles`）。若配置了 `protected_profiles`，使用 `@all` / `--all-tabs` 时默认需要每次显式传 `--allow-all-profiles`（或显式执行 `pw-chrome-setup.py configure --allow-all-tabs true` 放行）。All-Tabs 模式下的 `detach`、`cleanup` 与 `Stop` Hook 只断开连接，**永不自动关闭任何标签页**。

## Step 6：可选——安装命令与配置当前 Agent `Stop` Hook

以下两项均在用户确认或明确要求时执行，不强行改动外部环境。

### 6.1 安装 `~/.local/bin/pw-chrome` launcher

```bash
python3 "$S/pw-chrome-setup.py" install --dry-run
python3 "$S/pw-chrome-setup.py" install
```

- 在 `${PW_CHROME_BIN_DIR:-~/.local/bin}` 原子写入带 `# pw-chrome-launcher-v1` 标记的 `0755` launcher，通过 `bash` 调用本 Skill 的 `scripts/pw-chrome`（不受安装器去除 `+x` 位影响）。
- 若目标路径已存在且不属于本 Skill（如已有 dotfiles 管理的 `pw-chrome`），脚本会 **fail closed** 保留原有文件；直接沿用已有命令、改用 `--bin-dir`，或继续以 `bash "$S/pw-chrome"` 调用即可。
- 卸载 launcher：`python3 "$S/pw-chrome-setup.py" uninstall --dry-run` → `uninstall`（不影响 Hook 或配置）。

### 6.2 配置当前 Agent 原生 `Stop` 自动清理 Hook

`Stop` Hook 会在回合结束时自动断开本会话创建的临时标签页与调试条（保留 `--handoff` 与 `--foreground`/`--keep-open` 页面），避免 Chrome 残留调试横幅或标签组。

**严格按当前 Agent 原生约定自配置，只配置当前活跃 runtime，不写本机其他 coding agent 的配置：**

1. 读取当前 runtime / 版本的官方 Hook 文档和 live 配置文件，确认 `Stop` 事件的配置路径、schema 与 reload 方式。
2. 解析当前 Skill 中 `scripts/pw-chrome` 的绝对路径（记为 `<abs-pw-chrome>`）。
3. 在当前 runtime 的 Hook 配置中查找 ownership marker `PW_CHROME_HOOK_ID=pw-chrome-stop-v1`：已有条目就地幂等更新，其余所有 Hook 原样保留。首次修改前在同目录做备份。
4. 按当前 runtime 配置 `type: command` 的 `Stop` Hook（timeout 建议 `15` 秒），**始终通过 `bash` 启动**，不以 `chmod` Skill 缓存目录作为修复：
   - **Antigravity**（`~/.gemini/config/hooks.json`，需输出 `{"decision":"allow"}`）：
     ```bash
     PW_CHROME_HOOK_ID=pw-chrome-stop-v1 bash '<abs-pw-chrome>' stop-hook --runtime antigravity
     ```
   - **Claude Code**（当前 runtime 官方 `Stop` hook 配置，输出 `{}`）：
     ```bash
     PW_CHROME_HOOK_ID=pw-chrome-stop-v1 bash '<abs-pw-chrome>' stop-hook --runtime claude
     ```
   - **Codex**（当前 runtime 官方 `Stop` hook 配置，输出 `{}`）：
     ```bash
     PW_CHROME_HOOK_ID=pw-chrome-stop-v1 bash '<abs-pw-chrome>' stop-hook --runtime codex
     ```
5. **运行时会话 ID 边界说明**：Antigravity（`ANTIGRAVITY_CONVERSATION_ID`）与 Codex（`CODEX_THREAD_ID`）会在命令环境中自动注入会话 ID，因此能精确按回合自动追踪与回收；若当前 runtime 未向命令环境注入会话 ID（如未提供 `CLAUDE_SESSION_ID`），日常任务结束请显式执行 `pw-chrome detach --session=<slug> --close-tabs`，并由默认 `idle_timeout_ms=3600000` 兜底。
6. **冒烟验证与回读**：
   - Antigravity：`printf '{"conversationId":"smoke-none","fullyIdle":true}\n' | PW_CHROME_HOOK_ID=pw-chrome-stop-v1 bash '<abs-pw-chrome>' stop-hook --runtime antigravity` → exit `0`，stdout 为 `{"decision":"allow"}`。
   - Claude Code / Codex：`printf '{"session_id":"smoke-none","hook_event_name":"Stop"}\n' | PW_CHROME_HOOK_ID=pw-chrome-stop-v1 bash '<abs-pw-chrome>' stop-hook --runtime claude` → exit `0`，stdout 为 `{}`。
   - 回读配置文件确认当前 runtime 恰有一个 owned handler 且未破坏其他配置。
7. **移除 Hook**：用户要求移除时，仅按 `PW_CHROME_HOOK_ID=pw-chrome-stop-v1` 删除当前 runtime 中的对应条目，保留所有其他 Hook。

## Step 7：端到端冒烟验收

选取一个已就绪的非受保护 Profile 运行最小闭环：

```bash
bash "$S/pw-chrome" run <ready-profile> --session=setup-smoke goto about:blank
bash "$S/pw-chrome" run <ready-profile> --session=setup-smoke tab-list
bash "$S/pw-chrome" detach <ready-profile> --session=setup-smoke --close-tabs
python3 "$S/pw-chrome-setup.py" doctor
```

**完成标准：** `tab-list` 正常返回标签页、`detach --close-tabs` 干净关闭且不留灰色孤儿分组、`doctor` 返回 `READY`（exit 0）。之后返回 [SKILL.md](../SKILL.md) 开始日常使用。
