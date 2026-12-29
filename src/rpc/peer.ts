/**
 * JSON-RPC 2.0 over a line-based channel: one JSON message per line.
 * Used for every process link (the Rust core and the worker now, the plugin host and plugins later).
 * Environment-independent: the caller supplies `send` and feeds received lines to `receive`.
 */

export const PROTOCOL_VERSION = 1

export const RpcErrorCode = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InternalError: -32603,
  ApplicationError: -32000,
  RequestCancelled: -32800,
} as const

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message)
    this.name = "RpcError"
  }
}

type Id = number | string

interface RequestMessage {
  jsonrpc: "2.0"
  id: Id
  method: string
  params?: unknown
}

interface NotificationMessage {
  jsonrpc: "2.0"
  method: string
  params?: unknown
}

interface ResponseMessage {
  jsonrpc: "2.0"
  id: Id | null
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

export interface HandlerContext {
  /** Aborted when the caller sends `$/cancel` or the channel closes. */
  signal: AbortSignal
}

export type RequestHandler = (params: unknown, context: HandlerContext) => unknown
export type NotificationHandler = (params: unknown) => void

export interface RequestOptions {
  signal?: AbortSignal
  timeoutMs?: number
}

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  cleanup: () => void
}

export interface RpcPeerOptions {
  send: (line: string) => void
  /** Called for messages that can't be handled (bad JSON, unknown notifications, late responses). */
  onProtocolError?: (message: string) => void
}

export class RpcPeer {
  private nextId = 1
  private readonly pending = new Map<Id, PendingRequest>()
  private readonly running = new Map<Id, AbortController>()
  private readonly requestHandlers = new Map<string, RequestHandler>()
  private readonly notificationHandlers = new Map<string, NotificationHandler>()
  private closedReason: string | null = null

  constructor(private readonly options: RpcPeerOptions) {}

  handle(method: string, handler: RequestHandler): void {
    this.requestHandlers.set(method, handler)
  }

  onNotification(method: string, handler: NotificationHandler): void {
    this.notificationHandlers.set(method, handler)
  }

  notify(method: string, params?: unknown): void {
    if (this.closedReason) return
    this.write({ jsonrpc: "2.0", method, params } satisfies NotificationMessage)
  }

  request<T>(method: string, params?: unknown, options: RequestOptions = {}): Promise<T> {
    if (this.closedReason) return Promise.reject(new RpcError(RpcErrorCode.InternalError, `Channel closed: ${this.closedReason}`))
    if (options.signal?.aborted) return Promise.reject(abortError())
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const onAbort = () => {
        this.pending.get(id)?.cleanup()
        this.pending.delete(id)
        this.notify("$/cancel", { id })
        reject(abortError())
      }
      const cleanup = () => {
        if (timer) clearTimeout(timer)
        options.signal?.removeEventListener("abort", onAbort)
      }
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        cleanup,
      })
      options.signal?.addEventListener("abort", onAbort, { once: true })
      if (options.timeoutMs !== undefined) {
        timer = setTimeout(() => {
          cleanup()
          this.pending.delete(id)
          this.notify("$/cancel", { id })
          reject(new RpcError(RpcErrorCode.RequestCancelled, `Request "${method}" timed out after ${options.timeoutMs} ms`))
        }, options.timeoutMs)
      }
      this.write({ jsonrpc: "2.0", id, method, params } satisfies RequestMessage)
    })
  }

  /** Feed one received line. */
  receive(line: string): void {
    if (line.trim() === "") return
    let message: unknown
    try {
      message = JSON.parse(line)
    } catch {
      this.options.onProtocolError?.(`Unreadable message: ${line.slice(0, 200)}`)
      this.write({ jsonrpc: "2.0", id: null, error: { code: RpcErrorCode.ParseError, message: "Parse error" } })
      return
    }
    if (!isObject(message) || message.jsonrpc !== "2.0") {
      this.options.onProtocolError?.(`Not a JSON-RPC 2.0 message: ${line.slice(0, 200)}`)
      return
    }
    if (typeof message.method === "string") {
      if ("id" in message && (typeof message.id === "number" || typeof message.id === "string")) {
        const method = message.method
        this.handleRequest(message.id, method, message.params).catch((err: unknown) => {
          this.options.onProtocolError?.(`Request "${method}" could not be answered: ${errorMessage(err)}`)
        })
      } else {
        this.handleNotification(message.method, message.params)
      }
      return
    }
    if ("id" in message && (typeof message.id === "number" || typeof message.id === "string")) {
      this.handleResponse(message.id, message)
    }
  }

  /** Reject everything in flight; later calls fail at once. */
  close(reason: string): void {
    if (this.closedReason) return
    this.closedReason = reason
    for (const [, request] of this.pending) {
      request.cleanup()
      request.reject(new RpcError(RpcErrorCode.InternalError, `Channel closed: ${reason}`))
    }
    this.pending.clear()
    for (const [, controller] of this.running) controller.abort()
    this.running.clear()
  }

  private async handleRequest(id: Id, method: string, params: unknown): Promise<void> {
    const handler = this.requestHandlers.get(method)
    if (!handler) {
      this.write({ jsonrpc: "2.0", id, error: { code: RpcErrorCode.MethodNotFound, message: `Unknown method: ${method}` } })
      return
    }
    const controller = new AbortController()
    this.running.set(id, controller)
    try {
      const result = await handler(params, { signal: controller.signal })
      if (controller.signal.aborted) {
        this.write({ jsonrpc: "2.0", id, error: { code: RpcErrorCode.RequestCancelled, message: "Request cancelled" } })
      } else {
        this.write({ jsonrpc: "2.0", id, result: result ?? null })
      }
    } catch (err) {
      const error = err instanceof RpcError
        ? { code: err.code, message: err.message, data: err.data }
        : { code: controller.signal.aborted ? RpcErrorCode.RequestCancelled : RpcErrorCode.ApplicationError, message: errorMessage(err) }
      this.write({ jsonrpc: "2.0", id, error })
    } finally {
      this.running.delete(id)
    }
  }

  private handleNotification(method: string, params: unknown): void {
    if (method === "$/cancel") {
      const id = isObject(params) ? params.id : undefined
      if (typeof id === "number" || typeof id === "string") this.running.get(id)?.abort()
      return
    }
    const handler = this.notificationHandlers.get(method)
    if (!handler) {
      this.options.onProtocolError?.(`Unhandled notification: ${method}`)
      return
    }
    try {
      handler(params)
    } catch (err) {
      this.options.onProtocolError?.(`Notification "${method}" failed: ${errorMessage(err)}`)
    }
  }

  private handleResponse(id: Id, message: Record<string, unknown>): void {
    const request = this.pending.get(id)
    if (!request) return
    this.pending.delete(id)
    request.cleanup()
    const error = message.error
    if (isObject(error)) {
      const code = typeof error.code === "number" ? error.code : RpcErrorCode.InternalError
      const text = typeof error.message === "string" ? error.message : "Unknown error"
      request.reject(new RpcError(code, text, error.data))
    } else {
      request.resolve(message.result)
    }
  }

  private write(message: RequestMessage | NotificationMessage | ResponseMessage): void {
    this.options.send(JSON.stringify(message))
  }
}

/** Tells whether a value is a plain object (not null and not an array). */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Returns the message of an Error, or the value as text for anything else that was thrown. */
function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Builds the error named "AbortError" that a cancelled call fails with, like the one fetch uses. */
function abortError(): Error {
  const error = new Error("The operation was aborted")
  error.name = "AbortError"
  return error
}
