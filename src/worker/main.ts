// stdout carries the protocol: send every console message to stderr, before other modules load.
import "./console-to-stderr"
import { runWorker } from "./worker"

// fetch with --use-system-ca and --use-env-proxy, and node:sqlite later, need Node 22.
const MIN_NODE_MAJOR = 22
const major = Number(process.versions.node.split(".")[0])
if (major < MIN_NODE_MAJOR) {
  console.error(`[worker] Node ${process.version} is too old; the background worker needs Node ${MIN_NODE_MAJOR} or newer`)
  process.exit(3)
}

process.stdin.setEncoding("utf8")
process.on("unhandledRejection", (reason) => {
  console.error("[worker] unhandled rejection:", reason)
})

runWorker({
  onInput: (listener) => process.stdin.on("data", (chunk: string) => listener(chunk)),
  onInputEnd: (listener) => process.stdin.on("end", listener),
  writeLine: (line) => {
    process.stdout.write(`${line}\n`)
  },
  log: (level, message) => console.error(`[worker] ${level}: ${message}`),
  exit: (code) => process.exit(code),
})
