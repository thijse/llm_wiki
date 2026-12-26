import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { describe, expect, it } from "vitest"
import { PluginRegistry } from "@/worker/plugin-registry"
import { parsePluginConfigSchema, parsePluginManifest } from "./manifest"
import {
  buildIsolatedPanelSrcDoc,
  handlePanelBridgeRequest,
  PANEL_CSP,
  type PanelBridgeHostCallbacks,
} from "./panel-bridge"

const REPO_ROOT = path.resolve(__dirname, "../../..")
const FOLDER_IMPORTER_DIR = path.join(REPO_ROOT, "examples/plugins/folder-importer-node")

describe("Phase 9 custom HTML panel isolation and bridge", () => {
  it("strips plugin-supplied CSP tags and injects strict network-blocking CSP + MessageChannel bootstrap", () => {
    const raw = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src *"><title>Test</title></head><body><h1>Hi</h1></body></html>`
    const isolated = buildIsolatedPanelSrcDoc(raw)
    expect(isolated).not.toContain("default-src *")
    expect(isolated).toContain(PANEL_CSP)
    expect(isolated).toContain("connect-src 'none'")
    expect(isolated).toContain("window.WikiPanel")
  })

  it("strips secret fields from reads, blocks secret/unknown patches, syncs shared draft, and checks paths", async () => {
    const manifest = parsePluginManifest({
      manifestVersion: 1,
      id: "demo-importer",
      name: "Demo Importer",
      version: "1.0.0",
      runtime: { kind: "node", entry: "worker.mjs" },
      commands: [
        { id: "run", title: "Run" },
        { id: "preview", title: "Preview", preview: true },
      ],
      panels: [{ id: "main", title: "Panel", entry: "ui/panel.html" }],
    })
    const schema = parsePluginConfigSchema({
      type: "object",
      properties: {
        sourceFolder: { type: "string", title: "Folder" },
        apiToken: { type: "string", format: "secret", title: "Token" },
      },
      required: ["sourceFolder"],
    })

    let draft: Record<string, unknown> = {
      sourceFolder: "",
      apiToken: "super-secret-never-leak",
    }
    let savedCount = 0
    let openedPage = ""

    const host: PanelBridgeHostCallbacks = {
      manifest,
      schema,
      readDraft: () => ({
        values: draft,
        defaults: { sourceFolder: "" },
        draftRevision: 1,
      }),
      patchDraft: (patch) => {
        draft = { ...draft, ...patch }
        return draft
      },
      saveDraft: async () => {
        savedCount += 1
      },
      invokeAction: async (cmd) => ({ summary: `Ran ${cmd}` }),
      getTheme: () => ({ theme: "dark", language: "en" }),
      openWikiPage: (rel) => {
        openedPage = rel
      },
    }

    // Read never exposes secret fields.
    const readRes = (await handlePanelBridgeRequest(host, "configuration.read", {})) as {
      values: Record<string, unknown>
      validationErrors: string[]
    }
    expect(readRes.values.apiToken).toBeUndefined()
    expect(readRes.validationErrors).toHaveLength(1) // sourceFolder empty

    // Secret and unknown fields cannot be patched from HTML.
    await expect(
      handlePanelBridgeRequest(host, "configuration.patchDraft", {
        patch: { apiToken: "attacker" },
      }),
    ).rejects.toThrow(/Secret field/)
    await expect(
      handlePanelBridgeRequest(host, "configuration.patchDraft", {
        patch: { unknownField: "x" },
      }),
    ).rejects.toThrow(/Unknown configuration field/)

    // Preview command works even while required field is incomplete.
    const previewOut = await handlePanelBridgeRequest(host, "actions.invoke", { command: "preview" })
    expect(previewOut).toEqual({ summary: "Ran preview" })

    // Non-preview run and save reject while required field is empty.
    await expect(handlePanelBridgeRequest(host, "configuration.save", {})).rejects.toThrow(/required/)
    await expect(handlePanelBridgeRequest(host, "actions.invoke", { command: "run" })).rejects.toThrow(/required/)

    // Valid patch updates shared draft, allowing save and run.
    await handlePanelBridgeRequest(host, "configuration.patchDraft", {
      patch: { sourceFolder: "D:/Notes" },
    })
    expect(draft.sourceFolder).toBe("D:/Notes")
    await handlePanelBridgeRequest(host, "configuration.save", {})
    expect(savedCount).toBe(1)

    // Path traversal in navigation.openWikiPage is rejected.
    await expect(
      handlePanelBridgeRequest(host, "navigation.openWikiPage", { path: "wiki/../secret.md" }),
    ).rejects.toThrow(/Invalid wiki page path/)
    await handlePanelBridgeRequest(host, "navigation.openWikiPage", { path: "wiki/index.md" })
    expect(openedPage).toBe("wiki/index.md")
  })

  it("loads and isolates the Folder Importer plugin's real ui/panel.html", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "llmwiki-p9-"))
    try {
      const reg = new PluginRegistry(tmp)
      const installed = await reg.installFromFolder(FOLDER_IMPORTER_DIR)
      expect(installed.manifest.panels).toHaveLength(1)
      const srcDoc = await reg.readPanelSrcDoc("folder-importer")
      expect(srcDoc).toContain(PANEL_CSP)
      expect(srcDoc).toContain("window.WikiPanel.connect()")
      expect(srcDoc).toContain("Run dry-run preview")
    } finally {
      await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined)
    }
  })
})
