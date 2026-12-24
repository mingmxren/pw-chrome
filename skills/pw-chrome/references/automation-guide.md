# 自动化命令速查、Helper API 与排障

日常复杂页面操作、脚本编写或排查连接/交互异常时按需查阅本页。下文 `$S` 为本 Skill 的 `scripts/` 绝对路径，`<cmd>` 为 `pw-chrome`（未装 launcher 时替换为 `bash "$S/pw-chrome"`）。

## `playwright-cli` 常用交互子命令速查

所有页面子命令均通过 `<cmd> run <profile> --session=<slug> <subcommand...>` 执行（如未单独安装 `playwright-cli` skill，可直接查此表）：

| 分类 | 命令示例 | 说明 |
| --- | --- | --- |
| 导航 | `goto 'https://...'` / `reload` / `go-back` / `go-forward` | zsh 下含 `?`、`&` 的 URL 加单引号 |
| 探查 | `snapshot` / `find "提交"` / `find --regex "/sign (in\|up)/i"` | `snapshot` 返回带 ref（如 `e15`）的页面树 |
| 基础交互 | `click e15` / `fill e5 "text"` / `type "query"` / `press Enter` / `select e9 "val"` / `check e12` / `hover e4` / `upload ./file.pdf` | 后台隐藏页优先用 `run-code` + DOM `.click()` 或 `pw-helper.mjs` 的 `safeClick` |
| 批量脚本 | `eval "document.title"` / `run-code --filename=/path/to/step.js` | 多步交互务必合并为 `run-code` 或 `pw-helper.mjs` 脚本 |
| 标签页 | `tab-list` / `tab-new 'https://...'` / `tab-select 1` / `tab-close` | `tab-list` 仅列当前 session 受控标签页 |
| 对话框 | `dialog-accept` / `dialog-accept "ok"` / `dialog-dismiss` | `beforeunload` 默认已屏蔽，测离开弹窗传 `--allow-beforeunload` |
| 诊断留证 | `screenshot --filename=/tmp/out.png` / `console` / `network` | 截图与大输出建议写入工作目录临时路径或 artifact 路径 |

## `pw-helper.mjs` 高速直连 Helper

`$S/pw-helper.mjs` 是零外部依赖的 Node ESM 模块：底层调用 `pw-chrome endpoint <profile> --session=<slug> --json` 拿到 `endpoint` 与 `playwright_lib`，直连 Playwright 管道（约 `~1ms`/操作，避免每次 `playwright-cli` 冷启 Node 的 `~1.2s` 开销）。未装 `~/.local/bin/pw-chrome` 时会自动回退到 `bash "$S/pw-chrome"`。

### 10 秒页面探针 CLI

写复杂脚本前先跑一行探针（输出标题、可见按钮、表单元数据、链接、弹窗及子 frame；**不输出输入框值，默认剥离 URL query**）：

```bash
node "$S/pw-helper.mjs" probe <profile> --session=<task-slug> [--url='https://...'] [--scope='.arco-modal'] [--no-frames] [--max=40]
```

### 导出 API 与脚本模板

- `connectSession({ profile, session, url, foreground, keepOpen, handoff, allowPersonal, ... })`
  返回 `{ browser, context, page, info, networkErrors, getEventCursor, drainEvents, disconnect, detach }`。
  - `await disconnect()` 只关闭脚本侧管道，不关标签页；
  - `await detach({ closeTabs: true })` 先断管道再执行 `pw-chrome detach --close-tabs`。
- `safeClick(locator, { timeout, scroll, mode })` / `safeScroll(locator)`：自动检测 `document.hidden`，后台态直接 DOM `.click()`，前台可见态走 `click({ force: true })` + DOM 兜底。
- `openPopupAsPage(page, triggerFn, { timeout, waitUntil })`：跨 frame 拦截 `window.open` / `<a target="_blank">` 捕获目标 URL，再通过 `context.newPage()` 打开为 100% Playwright 受控页签。
- `probePage(page, { scope, maxItems, includeFrames })` / `diffProbe(prev, curr)` / `createProbeTracker(page)`：局部子树探查与增量差分（无变化直接返回 `{ changed: false }`）。
- `getEventCursor()` / `drainEvents({ afterSeq, urlPattern, onlyErrors, clear, limit })`：按步骤游标抓取增量 `console_error` / `pageerror` / `requestfailed` / `http_error` 或命中 `urlPattern` 的接口状态（不存 query 与响应体）。
- `runSteps(steps, { checkpointFile, fromStep, page, diagDir, networkErrors, getEventCursor, drainEvents })`：步骤级 JSON 检查点（`0600`），已通过步骤自动跳过；传 `fromStep` 从指定步骤续跑；失败自动落盘截图、脱敏诊断 JSON 与本步增量 `stepEvents`。

最小可续跑脚本骨架：

```js
import { connectSession, runSteps, safeClick, createProbeTracker } from "<abs-skill-scripts>/pw-helper.mjs";

const conn = await connectSession({ profile: "Work", session: "checkout-e2e" });
const tracker = createProbeTracker(conn.page);

try {
  const fromStep = process.argv.find((a) => a.startsWith("--from-step="))?.split("=")[1];
  const res = await runSteps(
    [
      {
        name: "open_list",
        run: async () => {
          if (!conn.page.url().includes("/orders")) {
            await conn.page.goto("https://example.com/orders", { waitUntil: "domcontentloaded" });
          }
          return await tracker.snapshot();
        },
      },
      {
        name: "submit_action",
        run: async () => {
          const btn = conn.page.getByRole("button", { name: "Create" });
          await safeClick(btn);
          await conn.page.waitForSelector(".toast-success", { timeout: 10000 });
          return { ok: true };
        },
      },
    ],
    {
      checkpointFile: "/tmp/checkout-e2e-ckpt.json",
      fromStep,
      page: conn.page,
      diagDir: "/tmp/checkout-e2e-diag",
      networkErrors: conn.networkErrors,
      getEventCursor: conn.getEventCursor,
      drainEvents: conn.drainEvents,
    }
  );
  console.log(JSON.stringify(res, null, 2));
} finally {
  await conn.disconnect();
}
```

### 多账号并发与上下文隔离建议

- **多账号并行**：同一 Profile 下可开多个并发 `--session=s1..s5`（共享登录态、不串标签页）；不同账号建议分配到不同 Chrome Profile 并发运行。
- **缩减 UI 范围**：批量多账号/多单据回归时，全量 UI 交互与截图集中在 1–2 个代表性账号，其余账号的非 UI 校验优先用页内带 Cookie 的 `fetch()` 或接口工具完成。
- **事件等待替代固定休眠**：用 `waitForSelector` / `waitForResponse` / `waitForFunction` 替代固定 `waitForTimeout(3000)`。

## 隔离机制与已知行为

- **双重 Profile 强隔离**：attach 时同时注入 `PLAYWRIGHT_MCP_PROFILE_DIR_NAME=<dir>`（传给 Chrome `--profile-directory=<dir>`）和该 Profile 专属的 `PLAYWRIGHT_MCP_EXTENSION_TOKEN`。各 Profile 的扩展各自校验 Token，不会静默连错 Profile。
- **同 Profile 多会话隔离**：同一 Profile 支持同时开多个独立 Tab Group（共享登录态、不串标签页）。即使省略 `--session`，默认 `session_scope: "auto"` 也会按当前会话 ID（`ANTIGRAVITY_CONVERSATION_ID` / `CODEX_THREAD_ID` / `CLAUDE_SESSION_ID`）追加 6 位短后缀隔离；需跨会话共享时传 `--shared-session`。
- **弹窗回收与 `beforeunload` 屏蔽**：默认通过 `PLAYWRIGHT_MCP_INIT_SCRIPT`（`~/.cache/pw-chrome/init-session.js`）仅对 Playwright 受控标签页注入脚本，屏蔽离开确认弹窗并追踪 `window.open` / `<a target="_blank">` 窗口句柄，在 `detach --close-tabs` 与 `stop-hook` 时跨 frame 一起关闭子弹窗，避免 Chrome 残留灰色孤儿 Tab Group（如需测试离开弹窗传 `--allow-beforeunload`；禁用弹窗回收传 `--no-close-popups`）。
- **热路径免重复探活**：已连接过的 `(session, cwd)` 会记录 warm 标记，后续 `pw-chrome run` 单次直调 `playwright-cli`；若守护进程意外退出会自动检测 `is not open` 并无感重连。
- **`cookie-list` 已知限制**：`playwright-cli cookie-list` 走不带 `browserContextId` 的浏览器级 CDP `Storage.getCookies`，多 Profile 共进程下可能串读当前活跃 Profile 的 Cookie 库，且 `cookie-set`/`cookie-clear` 会被扩展拒绝（不影响页面实际请求和站点登录态隔离）。**不要用 `cookie-list` 判断当前连接了哪个 Profile**；核验隔离请用页面内 `eval "document.cookie"`、`localStorage` 或站点实际账号信息。
- **产物输出与工作目录**：`PLAYWRIGHT_MCP_OUTPUT_DIR` 默认指向 `~/.cache/pw-chrome`，避免污染 Git 仓库；`playwright-cli` session 按 `cwd` 作用域管理，同任务后续命令应在相同工作目录执行。

## 故障排查速查

| 现象 / 报错 | 原因 | 处理方式 |
| --- | --- | --- |
| `missing token for profile ...` | `tokens.env` 未填该 Profile Token | 运行 `pw-chrome init`，用户在本地补填对应行，勿把 Token 发在聊天里；临时需弹窗手动批准可传 `--interactive` |
| `refusing to access protected profile ...` | 命中 `protected_profiles` 护栏 | 改用非受保护工作/测试 Profile；仅在用户明确指定操作个人 Profile 时传 `--allow-personal` |
| `Playwright Extension ... is not installed` | 目标 Profile 未装扩展或 `--browser` 渠道不对 | 用 `pw-chrome config` 核对 `browser`/`user_data_dir`，在目标 Profile 装扩展 |
| 后台 `click()` 超时或点完没反应 | 隐藏标签页 rAF 暂停 + CDP 合成鼠标事件被吞 | 改用 `pw-helper.mjs` 的 `safeClick()` 或 DOM `el.click()`；确需 `isTrusted` 事件时加 `--foreground` |
| `waitForEvent('page')` 30 秒超时 | 扩展不向 Playwright 派发弹窗 `Target.attachedToTarget` | 改用 `openPopupAsPage(page, triggerFn)` 或捕获 URL 后 `context.newPage()` |
| Chrome 残留灰色空 Tab Group | 会话异常中断或超时仅断 WebSocket 未关页签 | 运行 `pw-chrome cleanup`（或 `--all --close-tabs`）；平时显式 `detach --close-tabs` 并配置 `Stop` Hook |
| `cannot infer @default profile` | 未配置 `default_profile` 且存在 0 个或多个就绪 Profile | 运行 `pw-chrome-setup.py configure --default-profile <name>` 或显式传 `<profile>` |
