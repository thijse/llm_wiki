/**
 * Shared HTTP helpers routed through Tauri's Rust-backed plugin so
 * third-party endpoints that don't set browser-friendly CORS headers
 * still work. Every part of the app that hits a user-configured URL
 * (LLM chat, embedding, web search, anything new) should import from
 * here rather than call `fetch` directly.
 *
 * Why it matters:
 *  - MiniMax's /anthropic endpoint: CORS allow-headers omits x-api-key
 *  - Volcengine Ark /api/coding/v3: CORS omits Authorization entirely
 *  - Any enterprise / on-prem gateway that doesn't anticipate browser
 *    origins — a common shape across domestic Chinese clouds
 *
 * In unit tests (vitest / node) and in the background worker, the
 * platform host supplies Node's `fetch` instead, so helper functions in
 * this file can be imported from any environment without crashing at
 * module load.
 */

import { host } from "@/commands/host"
import { settings } from "@/ports"
import { isProxyActive, type ProxyConfig } from "@/lib/proxy-config"

let pluginFetchPromise: Promise<typeof globalThis.fetch> | null = null

type PluginRequestInit = RequestInit & {
  danger?: {
    acceptInvalidCerts?: boolean
    acceptInvalidHostnames?: boolean
  }
}

/** Adds the option to accept invalid certificates to a request, but only when a proxy is in use and the user turned that option on for it. */
export function withProxyTlsSettings(
  init: RequestInit | undefined,
  proxy: ProxyConfig,
): PluginRequestInit | undefined {
  if (!isProxyActive(proxy) || proxy.acceptInvalidCerts !== true) return init
  const pluginInit = init as PluginRequestInit | undefined
  return {
    ...pluginInit,
    danger: {
      ...pluginInit?.danger,
      acceptInvalidCerts: true,
    },
  }
}

/**
 * Returns the fetch function for user-configured endpoints: Tauri's
 * HTTP plugin in the app, Node's fetch in tests and the worker. Call
 * this once per request:
 *
 *   const httpFetch = await getHttpFetch()
 *   const response = await httpFetch(url, opts)
 *
 * The promise is cached, so repeated calls don't ask the host again.
 */
export function getHttpFetch(): Promise<typeof globalThis.fetch> {
  if (!pluginFetchPromise) {
    pluginFetchPromise = Promise.resolve()
      .then(() => host().httpFetch())
      .then((baseFetch) => {
        const configuredFetch: typeof globalThis.fetch = (input, init) => {
          // Read at request time so changing Network settings takes effect
          // immediately. The option is deliberately scoped to the proxy
          // toggle; disabling the proxy restores normal TLS verification.
          const proxy = settings().proxyConfig
          const requestInit = withProxyTlsSettings(init, proxy)
          return baseFetch(input, requestInit)
        }
        return configuredFetch
      })
      .catch(() => globalThis.fetch.bind(globalThis))
  }
  return pluginFetchPromise
}

/**
 * Detect fetch-level network failures across Tauri's different webview
 * backends. Each platform phrases the same failure class differently:
 *
 *   macOS / iOS (WebKit):       Error,  message === "Load failed"
 *   Windows    (Edge WebView2): TypeError, message === "Failed to fetch"
 *   Linux      (WebKitGTK):     Error,  message === "Load failed"
 *
 * They all collapse DNS / TLS / connection-refused / CORS-preflight
 * into a single opaque error with no structured detail. The only
 * reliable cross-platform signal is "not an AbortError AND one of
 * these generic network error shapes", which this helper centralizes.
 */
export function isFetchNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  if (err.name === "AbortError") return false
  // Chromium / Edge WebView2
  if (err.name === "TypeError") return true
  // WebKit (macOS / Linux GTK)
  if (err.message === "Load failed") return true
  // Chromium mid-stream drop
  if (err.message === "Failed to fetch") return true
  if (err.message.includes("network error")) return true
  return false
}
