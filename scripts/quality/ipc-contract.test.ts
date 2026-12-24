import { describe, expect, it } from "vitest"
import { argumentKey, candidateFiles, checkContract, extractInvokeCalls, parseCommandSignatures, parseRegistry } from "./ipc-contract.mjs"

describe("parseRegistry", () => {
  it("lists command paths and ignores comments", () => {
    const src = `
      .invoke_handler(tauri::generate_handler![
        commands::fs::read_file,
        // commands::fs::old_command,
        clip_server_status, /* inline */
        agent::skills::agent_list_skills,
      ])`
    expect(parseRegistry(src)).toEqual(["commands::fs::read_file", "clip_server_status", "agent::skills::agent_list_skills"])
  })

  it("returns an empty list without a registry", () => {
    expect(parseRegistry("fn main() {}")).toEqual([])
  })
})

describe("parseCommandSignatures", () => {
  it("drops injected parameters and marks Option as optional", () => {
    const src = `
      #[tauri::command]
      pub async fn spawn<R: tauri::Runtime>(
          app: tauri::AppHandle<R>,
          state: State<'_, CliState>,
          stream_id: String,
          messages: Vec<Message>,
          working_directory: Option<String>,
          map: HashMap<String, Vec<(u32, String)>>,
      ) -> Result<(), String> { Ok(()) }`
    expect(parseCommandSignatures(src).get("spawn")).toEqual({
      renameAll: null,
      params: [
        { name: "stream_id", optional: false },
        { name: "messages", optional: false },
        { name: "working_directory", optional: true },
        { name: "map", optional: false },
      ],
    })
  })

  it("reads rename_all, mut bindings and where clauses with -> in bounds", () => {
    const src = `
      #[tauri::command(rename_all = "snake_case")]
      fn edit<F>(mut request: Request, window: tauri::Window, raw: tauri::ipc::Request<'_>) -> String where F: Fn() -> u8 { String::new() }`
    expect(parseCommandSignatures(src).get("edit")).toEqual({ renameAll: "snake_case", params: [{ name: "request", optional: false }] })
  })

  it("ignores functions without the command attribute", () => {
    expect(parseCommandSignatures("fn helper(a: u8) {}").size).toBe(0)
  })
})

describe("argumentKey", () => {
  it("maps snake_case parameters to camelCase keys by default", () => {
    expect(argumentKey("project_path", null)).toBe("projectPath")
    expect(argumentKey("path", null)).toBe("path")
    expect(argumentKey("project_path", "snake_case")).toBe("project_path")
  })
})

describe("extractInvokeCalls", () => {
  it("reads literal names and object keys, and marks computed parts as unknown", () => {
    const src = `
      invoke<string>("read_file", { path, extractImages: options?.extractImages })
      invoke("api_server_status")
      invoke("claude_cli_spawn", payload)
      invoke("x", { ...rest, a })
      invoke(name, { a })
      other("not_invoke", {})`
    const calls = extractInvokeCalls(src, "src/a.ts")
    expect(calls.map((c) => [c.command, c.keys])).toEqual([
      ["read_file", ["path", "extractImages"]],
      ["api_server_status", []],
      ["claude_cli_spawn", null],
      ["x", null],
      [null, ["a"]],
    ])
    expect(calls[0]).toMatchObject({ file: "src/a.ts", line: 2 })
  })

  it("parses TSX", () => {
    const calls = extractInvokeCalls(`const b = <button onClick={() => invoke("a", { id })} />`, "src/b.tsx")
    expect(calls).toEqual([{ command: "a", keys: ["id"], file: "src/b.tsx", line: 1 }])
  })
})

describe("checkContract", () => {
  const commands = [
    { name: "read_file", path: "commands::fs::read_file", params: [{ name: "path", optional: false }, { name: "extract_images", optional: true }] },
    { name: "status", path: "status", params: [] },
    { name: "unparsed", path: "unparsed", params: null },
  ]
  const call = (command: string | null, keys: string[] | null) => ({ command, keys, file: "src/x.ts", line: 1 })

  it("accepts matching calls and reports commands never invoked", () => {
    const result = checkContract(commands, [call("read_file", ["path"]), call("read_file", ["path", "extractImages"])])
    expect(result.findings).toEqual([])
    expect(result.unused).toEqual(["status", "unparsed"])
  })

  it("reports unknown commands, unknown keys and missing required keys", () => {
    const { findings } = checkContract(commands, [call("read_flie", []), call("read_file", ["filePath"])])
    expect(findings.map((f) => f.rule)).toEqual(["unknown-command", "unknown-argument", "missing-argument"])
    expect(findings[1].message).toContain('"filePath"')
    expect(findings[2].message).toContain('"path"')
    expect(findings.every((f) => f.severity === "error" && f.tool === "ipc-contract")).toBe(true)
  })

  it("does not guess when the payload, name or signature is unknown", () => {
    const { findings, unchecked } = checkContract(commands, [call("read_file", null), call(null, ["a"]), call("unparsed", ["x"])])
    expect(findings).toEqual([])
    expect(unchecked).toHaveLength(3)
  })

  it("honours rename_all", () => {
    const snake = [{ name: "c", path: "c", params: [{ name: "project_path", optional: false }] }]
    expect(checkContract(snake, [call("c", ["project_path"])], new Map([["c", "snake_case"]])).findings).toEqual([])
    expect(checkContract(snake, [call("c", ["project_path"])]).findings.map((f) => f.rule)).toEqual(["unknown-argument", "missing-argument"])
  })
})

describe("candidateFiles", () => {
  it("maps registry paths to module files", () => {
    expect(candidateFiles("commands::fs::read_file")).toEqual(["commands/fs.rs", "commands/fs/mod.rs"])
    expect(candidateFiles("clip_server_status")).toEqual(["lib.rs"])
    expect(candidateFiles("crate::agent::skills::list")).toEqual(["agent/skills.rs", "agent/skills/mod.rs"])
  })
})
