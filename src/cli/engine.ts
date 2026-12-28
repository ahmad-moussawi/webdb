import { WasmEngine } from "../core/wasm/entry.js";
import { JsEngine } from "../core/js/entry.js";
import type { WebDbCoreEngine } from "../core/js/vm_host.js";

export type CoreMode = "wasm" | "js";

export function createEngine(core: CoreMode): WebDbCoreEngine {
  return core === "js" ? new JsEngine() : new WasmEngine();
}
