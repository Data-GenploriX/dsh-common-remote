import { DshAdapter } from "./dsh.js";
import { OpenClawAdapter } from "./openclaw.js";

/**
 * Adapter type registry. Add a backend by importing its class and putting it
 * in this map; everything else (config validation, router, settings form)
 * comes from the class's static `meta` / `normalizeConfig`.
 */
const ADAPTER_CLASSES = new Map([
  [DshAdapter.type, DshAdapter],
  [OpenClawAdapter.type, OpenClawAdapter],
]);

export function getAdapterClass(type) {
  return typeof type === "string" ? ADAPTER_CLASSES.get(type) || null : null;
}

/** Public, JSON-safe metadata for the settings page. */
export function listAdapterTypes() {
  return [...ADAPTER_CLASSES.values()].map((cls) => ({
    type: cls.type,
    name: cls.meta.name,
    description: cls.meta.description || "",
    configSchema: Array.isArray(cls.meta.configSchema) ? cls.meta.configSchema : [],
    capabilities: { ...(cls.meta.capabilities || {}) },
  }));
}
