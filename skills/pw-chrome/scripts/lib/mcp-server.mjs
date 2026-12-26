/**
 * lib/mcp-server.mjs - Zero-dependency stdio JSON-RPC 2.0 MCP server for pw-chrome.
 *
 * Exposes 10 token-smart browser automation tools over newline-delimited JSON-RPC 2.0
 * without any external MCP SDK dependencies.
 */

import { StringDecoder } from "node:string_decoder";

export const MCP_PROTOCOL_VERSION = "2024-11-05";
export const SUPPORTED_MCP_PROTOCOL_VERSIONS = new Set(["2024-11-05", "2025-03-26"]);

const TOOL_NAME_TO_IMPL_KEY = Object.freeze({
  pw_chrome_profiles: "profiles",
  pw_chrome_tabs: "tabs",
  pw_chrome_open: "open",
  pw_chrome_snapshot: "snapshot",
  pw_chrome_text: "text",
  pw_chrome_screenshot: "screenshot",
  pw_chrome_batch: "batch",
  pw_chrome_console: "console",
  pw_chrome_network: "network",
  pw_chrome_session_control: "sessionControl",
});

export const MCP_TOOL_DEFINITIONS = Object.freeze([
  {
    name: "pw_chrome_profiles",
    description:
      "List discovered local Chrome/Edge profiles, bridge connection status, default profile, and protected profile settings.",
    inputSchema: {
      type: "object",
      properties: {
        browser: {
          type: "string",
          description: "Optional browser filter (e.g. chrome, msedge, brave, chrome-canary).",
        },
      },
    },
  },
  {
    name: "pw_chrome_tabs",
    description:
      "List open tabs in a Chrome/Edge profile with optional URL/title substring filters.",
    inputSchema: {
      type: "object",
      properties: {
        profile: {
          type: "string",
          description: "Profile name, directory, or alias.",
        },
        match: {
          type: "string",
          description: "Case-insensitive substring matching either URL or title.",
        },
        url: {
          type: "string",
          description: "Case-insensitive substring filter on tab URL.",
        },
        title: {
          type: "string",
          description: "Case-insensitive substring filter on tab title.",
        },
        context: {
          type: "string",
          description: "Optional context ID prefix filter.",
        },
        group: {
          type: "string",
          description: "Optional tab group / session filter.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          description: "Optional maximum number of tabs to return.",
        },
        keepQuery: {
          type: "boolean",
          description: "Include query strings in returned URLs (default false).",
        },
        allowProtected: {
          type: "boolean",
          description: "Allow targeting a protected profile.",
        },
      },
    },
  },
  {
    name: "pw_chrome_open",
    description:
      "Open a new tab or attach to an existing tab/session in a Chrome/Edge profile, enforcing domain and expected-target guards.",
    inputSchema: {
      type: "object",
      properties: {
        profile: {
          type: "string",
          description: "Profile name, directory, or alias.",
        },
        url: {
          type: "string",
          description: "URL to open in a new tab.",
        },
        session: {
          type: "string",
          description: "Session name to create or reuse.",
        },
        tab: {
          type: "string",
          description: "Existing tab index or tabId to attach in existing-tab mode.",
        },
        tabMatch: {
          type: "string",
          description: "Match an existing tab by URL or title substring in existing-tab mode.",
        },
        mode: {
          type: "string",
          enum: ["temp-group", "keep-open", "existing-tab"],
          description: "Session lifecycle mode.",
        },
        keepOpen: {
          type: "boolean",
          description: "Keep session tabs open when stopped (keep-open mode).",
        },
        handoff: {
          type: "boolean",
          description: "Open in foreground and keep open for user handoff.",
        },
        ttl: {
          type: "string",
          description: "Session idle timeout duration (e.g. '30m', '1h').",
        },
        label: {
          type: "string",
          description: "Optional tab group label.",
        },
        foreground: {
          type: "boolean",
          description: "Bring the tab/window to foreground (default false).",
        },
        followPopups: {
          type: "boolean",
          description:
            "In existing-tab mode, attach to child popup tabs without grouping or closing user tabs.",
        },
        allowProtected: {
          type: "boolean",
          description: "Allow targeting a protected profile.",
        },
        allowDomains: {
          type: "array",
          items: { type: "string" },
          description: "Optional domain/origin allowlist rules for this target.",
        },
        denyDomains: {
          type: "array",
          items: { type: "string" },
          description: "Optional domain/origin denylist rules (always takes precedence).",
        },
        expectOrigin: {
          type: "string",
          description: "Abort with TARGET_MISMATCH if tab origin does not match.",
        },
        expectUrl: {
          type: "string",
          description: "Abort with TARGET_MISMATCH if tab URL does not match prefix or wildcard pattern.",
        },
      },
    },
  },
  {
    name: "pw_chrome_snapshot",
    description:
      "Capture a token-smart ARIA accessibility snapshot of a tab; supports interactive-only filtering and incremental --diff.",
    inputSchema: {
      type: "object",
      properties: {
        profile: {
          type: "string",
          description: "Profile name, directory, or alias.",
        },
        session: {
          type: "string",
          description: "Live session name.",
        },
        tab: {
          type: "string",
          description: "Tab index or tabId.",
        },
        tabMatch: {
          type: "string",
          description: "Match an open tab by URL or title substring.",
        },
        url: {
          type: "string",
          description: "Optional URL to open if creating a new session.",
        },
        interactive: {
          type: "boolean",
          description: "Keep only interactive controls and minimal structural landmarks/headings.",
        },
        diff: {
          type: "boolean",
          description: "Emit incremental line diff against the prior snapshot of the same target/origin.",
        },
        full: {
          type: "boolean",
          description: "Force a full snapshot even when diff is enabled.",
        },
        depth: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          description: "Maximum ARIA tree depth (default 15).",
        },
        maxChars: {
          type: "integer",
          minimum: 100,
          description: "Maximum output character count (default 30000).",
        },
        expectOrigin: {
          type: "string",
          description: "Expected tab origin guard.",
        },
        expectUrl: {
          type: "string",
          description: "Expected tab URL prefix or wildcard guard.",
        },
        allowProtected: {
          type: "boolean",
          description: "Allow targeting a protected profile.",
        },
        allowDomains: {
          type: "array",
          items: { type: "string" },
        },
        denyDomains: {
          type: "array",
          items: { type: "string" },
        },
      },
    },
  },
  {
    name: "pw_chrome_text",
    description:
      "Extract clean, article-prioritized visible page text from a tab without full DOM/ARIA overhead.",
    inputSchema: {
      type: "object",
      properties: {
        profile: {
          type: "string",
          description: "Profile name, directory, or alias.",
        },
        session: {
          type: "string",
          description: "Live session name.",
        },
        tab: {
          type: "string",
          description: "Tab index or tabId.",
        },
        tabMatch: {
          type: "string",
          description: "Match an open tab by URL or title substring.",
        },
        url: {
          type: "string",
          description: "Optional URL to open if creating a new session.",
        },
        maxChars: {
          type: "integer",
          minimum: 100,
          description: "Maximum output character count (default 30000).",
        },
        expectOrigin: {
          type: "string",
          description: "Expected tab origin guard.",
        },
        expectUrl: {
          type: "string",
          description: "Expected tab URL prefix or wildcard guard.",
        },
        allowProtected: {
          type: "boolean",
          description: "Allow targeting a protected profile.",
        },
        allowDomains: {
          type: "array",
          items: { type: "string" },
        },
        denyDomains: {
          type: "array",
          items: { type: "string" },
        },
      },
    },
  },
  {
    name: "pw_chrome_screenshot",
    description:
      "Capture a compositor-scaled, cropped, or compact JPEG/WebP/PNG screenshot of a tab in CSS viewport coordinates.",
    inputSchema: {
      type: "object",
      properties: {
        profile: {
          type: "string",
          description: "Profile name, directory, or alias.",
        },
        session: {
          type: "string",
          description: "Live session name.",
        },
        tab: {
          type: "string",
          description: "Tab index or tabId.",
        },
        tabMatch: {
          type: "string",
          description: "Match an open tab by URL or title substring.",
        },
        url: {
          type: "string",
          description: "Optional URL to open if creating a new session.",
        },
        format: {
          type: "string",
          enum: ["png", "jpeg", "webp"],
          description: "Image format (default png; jpeg recommended for compact vision payloads).",
        },
        quality: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Compression quality for jpeg/webp (default 80).",
        },
        scale: {
          type: "number",
          exclusiveMinimum: 0,
          maximum: 1,
          description: "Compositor scale factor in (0, 1].",
        },
        maxWidth: {
          type: "integer",
          minimum: 1,
          description: "Scale down so image width does not exceed maxWidth CSS pixels.",
        },
        region: {
          oneOf: [
            {
              type: "string",
              description: "Crop rectangle as 'x,y,w,h' in CSS viewport coordinates.",
            },
            {
              type: "object",
              properties: {
                x: { type: "number" },
                y: { type: "number" },
                width: { type: "number" },
                height: { type: "number" },
              },
              required: ["x", "y", "width", "height"],
            },
          ],
          description: "Optional crop region in CSS viewport coordinates.",
        },
        outputPath: {
          type: "string",
          description: "Optional file path to save the image; omit to return inline base64 image content.",
        },
        expectOrigin: {
          type: "string",
          description: "Expected tab origin guard.",
        },
        expectUrl: {
          type: "string",
          description: "Expected tab URL prefix or wildcard guard.",
        },
        allowProtected: {
          type: "boolean",
          description: "Allow targeting a protected profile.",
        },
        allowDomains: {
          type: "array",
          items: { type: "string" },
        },
        denyDomains: {
          type: "array",
          items: { type: "string" },
        },
      },
    },
  },
  {
    name: "pw_chrome_batch",
    description:
      "Run up to 50 sequential CDP steps (navigate, click, fill, type, key, scroll, wait, eval, snapshot, text, screenshot, console, network) over a single WebSocket connection.",
    inputSchema: {
      type: "object",
      properties: {
        profile: {
          type: "string",
          description: "Profile name, directory, or alias.",
        },
        session: {
          type: "string",
          description: "Live session name.",
        },
        tab: {
          type: "string",
          description: "Tab index or tabId.",
        },
        tabMatch: {
          type: "string",
          description: "Match an open tab by URL or title substring.",
        },
        url: {
          type: "string",
          description: "Optional URL to open if creating a new session.",
        },
        steps: {
          type: "array",
          minItems: 1,
          maxItems: 50,
          items: {
            type: "object",
            properties: {
              op: {
                type: "string",
                enum: [
                  "navigate",
                  "click",
                  "fill",
                  "type",
                  "key",
                  "scroll",
                  "wait",
                  "eval",
                  "snapshot",
                  "text",
                  "screenshot",
                  "console",
                  "network",
                ],
              },
            },
            required: ["op"],
          },
          description: "Ordered list of operations to run sequentially (stops on first error).",
        },
        expectOrigin: {
          type: "string",
          description: "Expected tab origin guard.",
        },
        expectUrl: {
          type: "string",
          description: "Expected tab URL prefix or wildcard guard.",
        },
        allowProtected: {
          type: "boolean",
          description: "Allow targeting a protected profile.",
        },
        allowDomains: {
          type: "array",
          items: { type: "string" },
        },
        denyDomains: {
          type: "array",
          items: { type: "string" },
        },
      },
      required: ["steps"],
    },
  },
  {
    name: "pw_chrome_console",
    description:
      "Read redacted console logs and exceptions buffered for a tab (auto-cleared on cross-origin navigation).",
    inputSchema: {
      type: "object",
      properties: {
        profile: {
          type: "string",
          description: "Profile name, directory, or alias.",
        },
        session: {
          type: "string",
          description: "Live session name.",
        },
        tab: {
          type: "string",
          description: "Tab index or tabId.",
        },
        tabMatch: {
          type: "string",
          description: "Match an open tab by URL or title substring.",
        },
        onlyErrors: {
          type: "boolean",
          description: "Return only error and assert entries.",
        },
        pattern: {
          type: "string",
          description: "Optional RegExp filter on message text.",
        },
        clear: {
          type: "boolean",
          description: "Clear buffered console entries after reading.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 500,
          description: "Maximum number of recent entries to return (default 100).",
        },
        allowProtected: {
          type: "boolean",
          description: "Allow targeting a protected profile.",
        },
      },
    },
  },
  {
    name: "pw_chrome_network",
    description:
      "Read secret-redacted network requests and responses buffered for a tab (auto-cleared on cross-origin navigation).",
    inputSchema: {
      type: "object",
      properties: {
        profile: {
          type: "string",
          description: "Profile name, directory, or alias.",
        },
        session: {
          type: "string",
          description: "Live session name.",
        },
        tab: {
          type: "string",
          description: "Tab index or tabId.",
        },
        tabMatch: {
          type: "string",
          description: "Match an open tab by URL or title substring.",
        },
        urlPattern: {
          type: "string",
          description: "Optional RegExp filter on request URL.",
        },
        statusMin: {
          type: "integer",
          minimum: 100,
          maximum: 599,
          description: "Filter to responses with HTTP status >= statusMin.",
        },
        failedOnly: {
          type: "boolean",
          description: "Return only failed or HTTP >= 400 requests.",
        },
        clear: {
          type: "boolean",
          description: "Clear buffered network entries after reading.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 500,
          description: "Maximum number of recent entries to return (default 100).",
        },
        allowProtected: {
          type: "boolean",
          description: "Allow targeting a protected profile.",
        },
      },
    },
  },
  {
    name: "pw_chrome_session_control",
    description:
      "List, handoff, extend, keep-open, mark deliverable, update policy (including followPopups), detach, or close pw-chrome sessions.",
    inputSchema: {
      type: "object",
      properties: {
        profile: {
          type: "string",
          description: "Optional profile name, directory, or alias.",
        },
        action: {
          type: "string",
          enum: ["list", "handoff", "keep", "extend", "policy", "detach", "deliverable", "close"],
          description: "Session control action to perform.",
        },
        session: {
          type: "string",
          description: "Target session name (required for actions other than list).",
        },
        by: {
          type: "string",
          description: "Extension duration delta (e.g. '30m', '1h') for extend.",
        },
        ttl: {
          type: "string",
          description: "Idle TTL duration (e.g. '30m', '1h') for keep/handoff/policy.",
        },
        label: {
          type: "string",
          description: "Optional tab group label for handoff/policy.",
        },
        keepOpen: {
          type: "boolean",
          description: "Toggle keepOpen policy on a session.",
        },
        followPopups: {
          type: "boolean",
          description: "Toggle followPopups on an existing-tab session.",
        },
        background: {
          type: "boolean",
          description: "Toggle background focus guard.",
        },
        allowProtected: {
          type: "boolean",
          description: "Allow targeting a protected profile.",
        },
      },
      required: ["action"],
    },
  },
]);

function screenshotMimeType(format) {
  const f = String(format || "png").toLowerCase();
  if (f === "jpeg" || f === "jpg") return "image/jpeg";
  if (f === "webp") return "image/webp";
  return "image/png";
}

function formatToolResult(toolName, result) {
  if (toolName === "pw_chrome_screenshot" && result && typeof result === "object") {
    if (typeof result.base64 === "string" && result.base64.length > 0 && !result.path) {
      const { base64, ...meta } = result;
      return {
        content: [
          {
            type: "image",
            data: base64,
            mimeType: screenshotMimeType(meta.format),
          },
          {
            type: "text",
            text: JSON.stringify(meta, null, 2),
          },
        ],
      };
    }
  }

  if (result && typeof result === "object" && Array.isArray(result.content)) {
    return {
      content: result.content,
      ...(result.isError ? { isError: true } : {}),
    };
  }

  if (typeof result === "string") {
    return {
      content: [{ type: "text", text: result }],
    };
  }

  return {
    content: [{ type: "text", text: JSON.stringify(result ?? {}, null, 2) }],
  };
}

export function createMcpServer({ version = "0.5.0", toolsImpl = {} } = {}) {
  const impl = toolsImpl && typeof toolsImpl === "object" ? toolsImpl : {};

  async function handleMessage(msg) {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request" },
      };
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
    const id = msg.id;
    const method = msg.method;

    // Notifications (no id) never produce a JSON-RPC reply.
    if (!hasId) {
      return null;
    }

    if (typeof method !== "string" || !method) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32600, message: "Invalid Request: missing method" },
      };
    }

    const replyOk = (result) => ({ jsonrpc: "2.0", id, result });
    const replyErr = (code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });

    switch (method) {
      case "initialize": {
        const requested = String(msg.params?.protocolVersion || "");
        const protocolVersion = SUPPORTED_MCP_PROTOCOL_VERSIONS.has(requested)
          ? requested
          : MCP_PROTOCOL_VERSION;
        return replyOk({
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "pw-chrome", version: String(version || "0.5.0") },
        });
      }

      case "ping":
        return replyOk({});

      case "tools/list":
        return replyOk({ tools: MCP_TOOL_DEFINITIONS });

      case "tools/call": {
        const toolName = String(msg.params?.name || "");
        const args =
          msg.params?.arguments && typeof msg.params.arguments === "object"
            ? msg.params.arguments
            : {};

        if (!Object.prototype.hasOwnProperty.call(TOOL_NAME_TO_IMPL_KEY, toolName)) {
          return replyOk({
            content: [{ type: "text", text: `Unknown tool: ${toolName || "(empty)"}` }],
            isError: true,
          });
        }

        const implKey = TOOL_NAME_TO_IMPL_KEY[toolName];
        const fn = impl[implKey];
        if (typeof fn !== "function") {
          return replyOk({
            content: [{ type: "text", text: `Tool '${toolName}' is not implemented` }],
            isError: true,
          });
        }

        try {
          const result = await fn(args);
          return replyOk(formatToolResult(toolName, result));
        } catch (err) {
          return replyOk({
            content: [{ type: "text", text: String(err?.message || err || "Tool execution failed") }],
            isError: true,
          });
        }
      }

      default:
        return replyErr(-32601, `Method not found: ${method}`);
    }
  }

  return { handleMessage };
}

export function runStdioMcpServer({
  version = "0.5.0",
  toolsImpl = {},
  input = process.stdin,
  output = process.stdout,
} = {}) {
  const server = createMcpServer({ version, toolsImpl });
  const decoder = new StringDecoder("utf8");

  return new Promise((resolve) => {
    let buffer = "";
    let outputClosed = false;
    let settled = false;
    let chain = Promise.resolve();

    const onOutputError = (err) => {
      if (err?.code === "EPIPE" || err?.code === "ERR_STREAM_DESTROYED") {
        outputClosed = true;
        return;
      }
      outputClosed = true;
    };

    const writeReply = (reply) => {
      if (!reply || outputClosed || output.destroyed || output.writableEnded) return;
      try {
        output.write(`${JSON.stringify(reply)}\n`);
      } catch (err) {
        if (err?.code === "EPIPE" || err?.code === "ERR_STREAM_DESTROYED") {
          outputClosed = true;
          return;
        }
        outputClosed = true;
      }
    };

    const processLine = async (rawLine) => {
      const line = rawLine.trim();
      if (!line) return;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        writeReply({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        });
        return;
      }

      if (Array.isArray(parsed)) {
        const replies = [];
        for (const item of parsed) {
          const rep = await server.handleMessage(item);
          if (rep !== null) replies.push(rep);
        }
        if (replies.length > 0) writeReply(replies);
        return;
      }

      const reply = await server.handleMessage(parsed);
      if (reply !== null) writeReply(reply);
    };

    const enqueueLine = (line) => {
      chain = chain.then(() => processLine(line)).catch(() => {});
    };

    const drainBuffer = (flushRemainder) => {
      let nlIdx = buffer.indexOf("\n");
      while (nlIdx !== -1) {
        const line = buffer.slice(0, nlIdx);
        buffer = buffer.slice(nlIdx + 1);
        enqueueLine(line);
        nlIdx = buffer.indexOf("\n");
      }
      if (flushRemainder && buffer.length > 0) {
        const rem = buffer;
        buffer = "";
        enqueueLine(rem);
      }
    };

    const cleanup = () => {
      input.off?.("data", onData);
      input.off?.("end", onEnd);
      input.off?.("close", onClose);
      input.off?.("error", onInputError);
      output.off?.("error", onOutputError);
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      buffer += decoder.end();
      drainBuffer(true);
      chain.finally(() => {
        cleanup();
        resolve();
      });
    };

    const onData = (chunk) => {
      if (settled) return;
      buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
      drainBuffer(false);
    };

    const onEnd = () => finish();
    const onClose = () => finish();
    const onInputError = () => finish();

    output.on("error", onOutputError);
    input.on("data", onData);
    input.on("end", onEnd);
    input.on("close", onClose);
    input.on("error", onInputError);

    if (input.readableEnded || input.destroyed) {
      finish();
    }
  });
}
