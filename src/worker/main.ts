// stdout carries the protocol: send every console message to stderr, before other modules load.
import "./console-to-stderr"
import { runWorker } from "./worker"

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
