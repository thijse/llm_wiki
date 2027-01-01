/**
 * The worker's "plugins.*" calls: installing, listing, configuring and running plugins. It creates
 * the plugin registry and the plugin runner the first time they are needed, asking the Rust core
 * where the plugin folders are.
 *
 * It also sets up the automatic activities and starts interrupted plugin runs again when a
 * project opens.
 */
import { refreshIndexEntries } from "@/lib/index-entries-service"
import { parseRepeatKey, repeatKeys } from "@/lib/repeat-keys"
import { settings } from "@/ports"
import { setSchemaAddendaProvider } from "@/lib/schema-addenda"
import type { InstalledPluginSummary } from "@/lib/plugins/manifest"
import { isRecord, stringParam } from "@/rpc/params"
import type { RpcPeer } from "@/rpc/peer"
import { createWorkerAutomation, registerAutomationService } from "./automation-service"
import { PluginRegistry } from "./plugin-registry"
import type { RunRecord } from "@/lib/runs"
import { PluginRunner, type HostBridge } from "./plugin-runner"
import { createRunResumer } from "./resume-runs"

export interface PluginServiceOptions {
  rootDir?: string
  bundledDir?: string
  publish?: (topic: string, payload: unknown) => void
  /** The saved runs of a project, to find interrupted runs to resume. */
  listRuns?: (projectPath: string) => Promise<RunRecord[]>
}

/** Registers the plugin and automation calls and returns the automation helpers for the worker's start-up code. */
export function registerPluginService(
  peer: RpcPeer,
  options: PluginServiceOptions = {},
): ReturnType<typeof createWorkerAutomation> & {
  refreshIndexEntries(projectPath: string): Promise<void>
  resumeInterrupted(projectPath: string): Promise<string[]>
} {
  let registryPromise: Promise<PluginRegistry> | null = null
  let runnerInstance: PluginRunner | null = null

  const getRegistry = (): Promise<PluginRegistry> => {
    if (!registryPromise) {
      registryPromise = (async () => {
        const dir = options.rootDir
          ?? await peer.request<string>("host.invoke", { command: "plugin_data_dir", args: {} })
        const bundledDir = options.bundledDir
          ?? (options.rootDir
            ? undefined
            : await peer
                .request<string | null>("host.invoke", { command: "plugin_bundled_dir", args: {} })
                .then((val) => (typeof val === "string" && val.trim() ? val : undefined))
                .catch(() => undefined))
        const reg = new PluginRegistry(dir, bundledDir)
        await reg.ensureLoaded()
        return reg
      })().catch((err: unknown) => {
        registryPromise = null
        throw err
      })
    }
    return registryPromise
  }

  setSchemaAddendaProvider(async () => {
    const reg = await getRegistry()
    return reg.readEnabledSchemaAddenda()
  })

  const hostBridge: HostBridge = {
    assignJob: async (runId, pid) => {
      await peer.request("host.invoke", {
        command: "plugin_assign_job",
        args: { runId, pid },
      })
    },
    releaseJob: async (runId, terminate) => {
      await peer.request("host.invoke", {
        command: "plugin_release_job",
        args: { runId, terminate },
      })
    },
    getCredential: async (pluginId, key) => {
      const res = await peer.request<unknown>("host.invoke", {
        command: "plugin_credential_get",
        args: { pluginId, key },
      })
      return typeof res === "string" ? res : null
    },
  }

  const getRunner = async (): Promise<PluginRunner> => {
    const reg = await getRegistry()
    runnerInstance ??= new PluginRunner(reg, hostBridge)
    return runnerInstance
  }

  const automation = createWorkerAutomation({ getRegistry, getRunner })
  registerAutomationService(peer, automation)

  /** Rewrites the plugins' index entries, leaving out plugins that are no longer installed. */
  const refreshEntries = async (projectPath: string): Promise<void> => {
    const reg = await getRegistry()
    const installed = new Set(reg.list().map((p) => `plugin:${p.manifest.id}`))
    await refreshIndexEntries(projectPath, {
      isOwnerActive: (owner) => !owner.startsWith("plugin:") || installed.has(owner),
    })
  }

  const notifyChanged = async (list: InstalledPluginSummary[]) => {
    const reg = await getRegistry()
    const triggers = await reg.getAutomationTriggers()
    automation.syncPlugins(list, triggers)
    options.publish?.("plugins.changed", { plugins: list })
  }

  peer.handle("plugins.list", async () => {
    const reg = await getRegistry()
    const list = reg.list()
    const triggers = await reg.getAutomationTriggers()
    automation.syncPlugins(list, triggers)
    return list
  })

  peer.handle("plugins.reload", async () => {
    const reg = await getRegistry()
    const list = await reg.reload()
    await notifyChanged(list)
    return list
  })

  peer.handle("plugins.install", async (params) => {
    const reg = await getRegistry()
    const installed = await reg.installFromFolder(stringParam(params, "sourceDir"))
    await notifyChanged(reg.list())
    return installed
  })

  peer.handle("plugins.setEnabled", async (params) => {
    const reg = await getRegistry()
    const pluginId = stringParam(params, "pluginId")
    const p = isRecord(params) ? params : {}
    const enabled = p.enabled === true
    const scope: "global" | "project" = p.scope === "project" ? "project" : "global"
    const projectPath = typeof p.projectPath === "string" ? p.projectPath : undefined
    const updated = await reg.setEnabled(pluginId, enabled, { scope, projectPath })
    await notifyChanged(reg.list())
    return updated
  })

  peer.handle("plugins.uninstall", async (params) => {
    const reg = await getRegistry()
    const pluginId = stringParam(params, "pluginId")
    await reg.uninstall(pluginId)
    automation.engine.unregisterSubscriber(`plugin:${pluginId}`)
    await notifyChanged(reg.list())
    let projectPath: string | undefined
    try {
      projectPath = settings().project?.path
    } catch {
      projectPath = undefined // no settings yet: no project is open
    }
    if (projectPath) {
      await refreshEntries(projectPath).catch((err: unknown) => {
        console.warn("[plugins] could not remove the index entries of the uninstalled plugin:", err)
      })
    }
    return { ok: true }
  })

  peer.handle("plugins.getSettings", async (params) => {
    const reg = await getRegistry()
    const pluginId = stringParam(params, "pluginId")
    const projectPath = isRecord(params) && typeof params.projectPath === "string"
      ? params.projectPath
      : undefined
    return reg.getSettingsSnapshot(pluginId, projectPath)
  })

  peer.handle("plugins.saveSettings", async (params) => {
    const reg = await getRegistry()
    const pluginId = stringParam(params, "pluginId")
    const scope: "global" | "project" =
      isRecord(params) && params.scope === "project" ? "project" : "global"
    const projectPath = isRecord(params) && typeof params.projectPath === "string"
      ? params.projectPath
      : undefined
    const values = isRecord(params) && isRecord(params.values) ? params.values : undefined
    let prompts: Record<string, string> | undefined
    if (isRecord(params) && isRecord(params.prompts)) {
      prompts = {}
      for (const [k, v] of Object.entries(params.prompts)) {
        if (typeof v === "string") prompts[k] = v
      }
    }
    return reg.saveSettings({ pluginId, scope, projectPath, values, prompts })
  })

  peer.handle("plugins.healthCheck", async (params) => {
    const runner = await getRunner()
    return runner.checkHealth(
      stringParam(params, "pluginId"),
      stringParam(params, "projectPath"),
    )
  })

  peer.handle("plugins.run", async (params) => {
    const runner = await getRunner()
    const pluginId = stringParam(params, "pluginId")
    const projectPath = stringParam(params, "projectPath")
    const p = isRecord(params) ? params : {}
    const idempotencyKey = parseRepeatKey(p.idempotencyKey)
    const scope = `plugins.run:${pluginId}${p.dryRun === true ? ":preview" : ""}`
    const res = await repeatKeys.runOnce(
      projectPath,
      scope,
      idempotencyKey,
      () => runner.run({
        pluginId,
        projectPath,
        command: typeof p.command === "string" ? p.command : undefined,
        trigger: typeof p.trigger === "string" ? p.trigger : undefined,
        dryRun: p.dryRun === true,
        checkHealthFirst: p.checkHealthFirst === true,
        idempotencyKey,
        input: isRecord(p.input) ? p.input : undefined,
        overrides: isRecord(p.overrides) ? p.overrides : undefined,
      }),
      // A stopped or skipped run did not do the work: a retry with the same key may try again.
      (result) => result.state === "done",
    )
    if (res.state === "stopped") {
      automation.engine.notifyStopped(`plugin:${pluginId}`, projectPath)
    }
    return res
  })

  peer.handle("plugins.schemaAddenda", async () => {
    const reg = await getRegistry()
    return reg.readEnabledSchemaAddenda()
  })

  peer.handle("plugins.readPanel", async (params) => {
    const reg = await getRegistry()
    const pluginId = stringParam(params, "pluginId")
    const panelId = isRecord(params) && typeof params.panelId === "string" ? params.panelId : undefined
    const srcDoc = await reg.readPanelSrcDoc(pluginId, panelId)
    return { srcDoc }
  })

  peer.handle("plugins.readManagedFile", async (params) => {
    const reg = await getRegistry()
    const pluginId = stringParam(params, "pluginId")
    const fileId = stringParam(params, "fileId")
    const projectPath = isRecord(params) && typeof params.projectPath === "string"
      ? params.projectPath
      : undefined
    return reg.readManagedFile(pluginId, fileId, projectPath)
  })

  peer.handle("plugins.saveManagedFile", async (params) => {
    const reg = await getRegistry()
    const pluginId = stringParam(params, "pluginId")
    const fileId = stringParam(params, "fileId")
    const p = isRecord(params) ? params : {}
    const projectPath = typeof p.projectPath === "string" ? p.projectPath : undefined
    const text = typeof p.text === "string" ? p.text : undefined
    return reg.writeManagedFile({
      pluginId,
      fileId,
      projectPath,
      text,
      data: p.data,
    })
  })

  const resumer = createRunResumer({
    listRuns: options.listRuns ?? (async () => []),
    run: async (runOptions) => (await getRunner()).run(runOptions),
  })

  return Object.assign(automation, {
    refreshIndexEntries: refreshEntries,
    resumeInterrupted: (projectPath: string) => resumer.resumeInterrupted(projectPath),
  })
}
