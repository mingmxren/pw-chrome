/**
 * PW Browser Bridge - Auditable MV3 Service Worker Entrypoint.
 *
 * Native ES module entrypoint (manifest.json `"type": "module"`). All runtime state is
 * encapsulated inside `createExtensionRuntime()` so importing this file in Node has zero
 * side effects while Chrome boots the Service Worker immediately with synchronous listeners.
 */

import { createExtensionRuntime } from "./lib/runtime.js";

export { createExtensionRuntime };
export {
  ALARM_NEXT,
  ALARM_RECONNECT,
  ALARM_SWEEP,
  DEFAULT_KEEP_TTL_MS,
  DEFAULT_TEMP_TTL_MS,
  EXTEND_STEP_MS,
  GROUP_COLORS,
  HOST_NAME,
  RESTRICTED_PROTOCOLS,
  SESSION_KEY_STATE,
  STORAGE_KEY_INSTANCE,
  STORAGE_KEY_PAUSED,
  STORAGE_KEY_PROBE,
  VALID_MODES,
  defaultTtlForMode,
  isDebuggableUrl,
  normalizeMode,
} from "./lib/constants.js";

if (typeof chrome !== "undefined" && chrome?.runtime?.id) {
  createExtensionRuntime(chrome).start();
}
