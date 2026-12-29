// @ts-check
// Logic only for the bundled-resources check: every file the Tauri configs bundle with the app must be in git
// or be made by a step of the build command that Tauri runs first. See check-resources.mjs for the file access.

/**
 * @typedef {{ file: string, json: any }} TauriConfig a tauri*.conf.json file (repository-relative path) and its content
 * @typedef {{ rule: string, path: string, message: string, severity: "error" }} ResourceFinding
 */

/**
 * The source paths of a config's `bundle.resources`, which Tauri accepts as a list or as a map of source to target.
 * @param {any} json
 * @returns {string[]}
 */
export function resourceSources(json) {
  const resources = json?.bundle?.resources
  if (Array.isArray(resources)) return resources.filter((r) => typeof r === "string")
  if (resources && typeof resources === "object") return Object.keys(resources)
  return []
}

/**
 * A resource path as Tauri reads it (relative to src-tauri/), made relative to the repository root.
 * @param {string} source
 */
export function repoPath(source) {
  const parts = ["src-tauri"]
  for (const part of source.replace(/\\/g, "/").split("/")) {
    if (part === "..") parts.pop()
    else if (part && part !== ".") parts.push(part)
  }
  return parts.join("/")
}

/**
 * The npm script that `build.beforeBuildCommand` runs, such as "build:desktop" for "npm run build:desktop".
 * @param {TauriConfig[]} configs
 * @returns {string | null}
 */
export function buildScriptName(configs) {
  for (const { json } of configs) {
    const match = /^npm run ([\w:-]+)$/.exec(String(json?.build?.beforeBuildCommand ?? "").trim())
    if (match) return match[1]
  }
  return null
}

/**
 * Findings for bundled resources that git does not store and that no step of the build command makes.
 * @param {{ configs: TauriConfig[], tracked: (path: string) => boolean, scripts: Record<string, string>, producers: Record<string, string> }} input
 *   `producers` maps a generated resource path to the text its build step has in the build command
 * @returns {ResourceFinding[]}
 */
export function checkResources({ configs, tracked, scripts, producers }) {
  /** @type {ResourceFinding[]} */
  const findings = []
  const scriptName = buildScriptName(configs)
  const buildCommand = scriptName ? scripts[scriptName] : undefined
  const mainConfig = configs.find((c) => c.json?.build)?.file ?? "src-tauri/tauri.conf.json"
  if (!scriptName || buildCommand === undefined) {
    findings.push({ rule: "no-build-command", path: mainConfig, severity: "error", message: `build.beforeBuildCommand must be "npm run <script>" with a script in package.json, so the bundled files can be checked` })
    return findings
  }
  for (const { file, json } of configs) {
    for (const source of resourceSources(json)) {
      const path = repoPath(source)
      if (tracked(path)) continue
      const step = producers[path]
      if (step === undefined) {
        findings.push({ rule: "unknown-resource", path: file, severity: "error", message: `${path} is bundled with the app, but git does not store it and no build step is known for it. Add it to the producers list in scripts/quality/check-resources.mjs` })
        continue
      }
      const commands = buildCommand.split("&&").map((c) => c.trim())
      const npmScript = /^npm run ([\w:-]+)$/.exec(step)?.[1]
      if (!commands.includes(step)) {
        findings.push({ rule: "resource-not-built", path: file, severity: "error", message: `${path} is bundled with the app and made by "${step}", but "npm run ${scriptName}" does not run that step, so a clean build fails` })
      }
      else if (npmScript && scripts[npmScript] === undefined) {
        findings.push({ rule: "resource-not-built", path: file, severity: "error", message: `${path} is made by "${step}", but package.json has no script "${npmScript}"` })
      }
    }
  }
  return findings
}
