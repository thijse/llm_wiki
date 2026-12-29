/**
 * Sandboxed custom HTML panel bridge (section 13.4 & v0.3 section 5.5–5.6):
 * - Injects a strict Content-Security-Policy (`default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:;`)
 *   so the panel cannot make external network requests or load remote scripts.
 * - Binds communication to a dedicated MessageChannel (`port1` <-> `port2`) per iframe load,
 *   never trusting global window message origins or a pluginId sent from inside the panel.
 * - Strips secret/credential fields from both reads and writes, and shares the live draft with
 *   the native schema form.
 */
import { isRecord } from "@/rpc/params"
import {
  secretFieldNames,
  validateSettingsAgainstSchema,
  type PluginConfigSchema,
  type PluginManifest,
} from "./manifest"

export const PANEL_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; frame-src 'none'; form-action 'none';"

const WIKI_PANEL_BOOTSTRAP_SCRIPT = `
<script>
(function () {
  let port = null;
  let nextId = 1;
  const pending = new Map();
  const readyWaiters = [];

  window.addEventListener("message", function onInit(ev) {
    if (!ev.data || ev.data.type !== "llm-wiki-panel-init" || !ev.ports || !ev.ports[0]) return;
    window.removeEventListener("message", onInit);
    port = ev.ports[0];
    port.onmessage = function (msgEv) {
      const data = msgEv.data;
      if (!data || typeof data !== "object") return;
      if (data.id !== undefined && pending.has(data.id)) {
        const entry = pending.get(data.id);
        pending.delete(data.id);
        if (data.error) entry.reject(new Error(data.error));
        else entry.resolve(data.result);
      }
    };
    while (readyWaiters.length > 0) {
      const resolve = readyWaiters.shift();
      resolve(api);
    }
  });

  const api = {
    call: function (method, params) {
      if (!port) return Promise.reject(new Error("WikiPanel channel is not connected yet"));
      const id = nextId++;
      return new Promise(function (resolve, reject) {
        pending.set(id, { resolve: resolve, reject: reject });
        port.postMessage({ id: id, method: method, params: params || {} });
      });
    }
  };

  window.WikiPanel = {
    connect: function () {
      if (port) return Promise.resolve(api);
      return new Promise(function (resolve) {
        readyWaiters.push(resolve);
      });
    }
  };
})();
</script>
`

/** Prepares a plugin panel's HTML for its frame: removes the panel's own security policy and adds the strict one and the `WikiPanel` script. */
export function buildIsolatedPanelSrcDoc(rawHtml: string): string {
  // Strip any existing meta CSP from the plugin so it cannot weaken the host's policy.
  const withoutCsp = rawHtml.replace(
    /<meta\b[^>]*http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>/gi,
    "",
  )
  const headInjection = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${PANEL_CSP}">${WIKI_PANEL_BOOTSTRAP_SCRIPT}`
  if (/<head\b[^>]*>/i.test(withoutCsp)) {
    return withoutCsp.replace(/<head\b[^>]*>/i, (match) => `${match}\n${headInjection}`)
  }
  return `<!doctype html><html><head>${headInjection}</head><body>${withoutCsp}</body></html>`
}

export interface PanelBridgeHostCallbacks {
  manifest: PluginManifest
  schema: PluginConfigSchema | null
  readDraft(): {
    values: Record<string, unknown>
    defaults: Record<string, unknown>
    draftRevision: number
  }
  patchDraft(patch: Record<string, unknown>): Record<string, unknown>
  saveDraft(): Promise<void>
  invokeAction(command: string, draftValues: Record<string, unknown>): Promise<unknown>
  getTheme(): { theme: string; language: string }
  openWikiPage?(relWikiPath: string): void
}

/**
 * Answers one request from a plugin panel, such as reading or changing the settings draft or running a declared command.
 * Secret fields are never shown to the panel and cannot be changed by it; unknown requests throw.
 */
export async function handlePanelBridgeRequest(
  host: PanelBridgeHostCallbacks,
  method: string,
  params: unknown,
): Promise<unknown> {
  const p = isRecord(params) ? params : {}
  const secrets = new Set(secretFieldNames(host.schema))

  switch (method) {
    case "configuration.read": {
      const snap = host.readDraft()
      const cleanValues: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(snap.values)) {
        if (!secrets.has(k)) cleanValues[k] = v
      }
      const cleanDefaults: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(snap.defaults)) {
        if (!secrets.has(k)) cleanDefaults[k] = v
      }
      return {
        pluginId: host.manifest.id,
        values: cleanValues,
        defaults: cleanDefaults,
        draftRevision: snap.draftRevision,
        validationErrors: validateSettingsAgainstSchema(cleanValues, host.schema),
      }
    }

    case "configuration.patchDraft": {
      if (!isRecord(p.patch)) {
        throw new Error('configuration.patchDraft requires a "patch" object')
      }
      const allowedKeys = host.schema ? new Set(Object.keys(host.schema.properties)) : null
      const sanitizedPatch: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(p.patch)) {
        if (secrets.has(k)) {
          throw new Error(`Secret field "${k}" cannot be modified from an HTML panel`)
        }
        if (allowedKeys && !allowedKeys.has(k)) {
          throw new Error(`Unknown configuration field "${k}"`)
        }
        sanitizedPatch[k] = v
      }
      const updated = host.patchDraft(sanitizedPatch)
      const cleanUpdated: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(updated)) {
        if (!secrets.has(k)) cleanUpdated[k] = v
      }
      return {
        values: cleanUpdated,
        validationErrors: validateSettingsAgainstSchema(cleanUpdated, host.schema),
      }
    }

    case "configuration.save": {
      const snap = host.readDraft()
      const errors = validateSettingsAgainstSchema(snap.values, host.schema)
      if (errors.length > 0) {
        throw new Error(`Cannot save invalid settings: ${errors.join("; ")}`)
      }
      await host.saveDraft()
      return { ok: true }
    }

    case "actions.invoke": {
      const command = typeof p.command === "string"
        ? p.command
        : typeof p.action === "string"
          ? p.action
          : ""
      const cmdSpec = host.manifest.commands.find((c) => c.id === command)
      if (!cmdSpec) {
        throw new Error(`Undeclared plugin command "${command}"`)
      }
      const snap = host.readDraft()
      const cleanValues: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(snap.values)) {
        if (!secrets.has(k)) cleanValues[k] = v
      }
      if (!cmdSpec.preview) {
        const errors = validateSettingsAgainstSchema(cleanValues, host.schema)
        if (errors.length > 0) {
          throw new Error(`Fix settings before running: ${errors.join("; ")}`)
        }
      }
      return await host.invokeAction(command, cleanValues)
    }

    case "ui.getTheme":
      return host.getTheme()

    case "navigation.openWikiPage": {
      const rel = typeof p.path === "string" ? p.path.replace(/\\/g, "/").replace(/^\/+/, "") : ""
      if (!rel.startsWith("wiki/") || rel.includes("..")) {
        throw new Error(`Invalid wiki page path "${String(p.path)}"`)
      }
      host.openWikiPage?.(rel)
      return { ok: true }
    }

    default:
      throw new Error(`Unsupported panel bridge method "${method}"`)
  }
}
