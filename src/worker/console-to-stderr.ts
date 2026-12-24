// The worker's stdout is the JSON-RPC channel; a stray console.log there would corrupt it.
const toStderr = (...args: unknown[]) => console.error(...args)
console.log = toStderr
console.info = toStderr
console.debug = toStderr
