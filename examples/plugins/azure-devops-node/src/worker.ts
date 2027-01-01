import * as fs from "node:fs/promises"
import * as path from "node:path"
import {
  PluginConfigurationError,
  definePlugin,
  readCommonConnectorConfig,
  slugify,
  startPluginWorker,
  submitConnectorBatch,
  type PluginRunContext,
  type PluginSourceRecord,
} from "@/plugin-sdk"

interface AdoWorkItem {
  id: number
  type: string
  title: string
  state: string
  assignedTo?: string
  changedDate: string
  parentId?: number
  description?: string
  tags?: string[]
  /** Earlier states seen on previous runs, oldest first. */
  stateHistory?: Array<{ state: string; date: string }>
}

/** Keeps a record of each state an item had: a change of state is news worth keeping. */
export function mergeWorkItem(cached: AdoWorkItem | undefined, fresh: AdoWorkItem): AdoWorkItem {
  const history = [...(cached?.stateHistory ?? [])]
  if (cached && cached.state !== fresh.state) {
    if (history.length === 0) history.push({ state: cached.state, date: cached.changedDate })
    history.push({ state: fresh.state, date: fresh.changedDate })
  }
  return { ...fresh, ...(history.length > 0 ? { stateHistory: history } : {}) }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

function parseWorkItems(raw: unknown): AdoWorkItem[] {
  const arr = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw.value)
      ? raw.value
      : isRecord(raw) && Array.isArray(raw.workItems)
        ? raw.workItems
        : []
  const out: AdoWorkItem[] = []
  for (const item of arr) {
    if (!isRecord(item)) continue
    const fields = isRecord(item.fields) ? item.fields : item
    const id = typeof item.id === "number" ? item.id : typeof fields["System.Id"] === "number" ? fields["System.Id"] : 0
    const title = typeof fields["System.Title"] === "string"
      ? fields["System.Title"]
      : typeof item.title === "string"
        ? item.title
        : ""
    if (!id || !title) continue
    const type = typeof fields["System.WorkItemType"] === "string"
      ? fields["System.WorkItemType"]
      : typeof item.type === "string"
        ? item.type
        : "Work Item"
    const state = typeof fields["System.State"] === "string"
      ? fields["System.State"]
      : typeof item.state === "string"
        ? item.state
        : "Active"
    const assignedObj = fields["System.AssignedTo"]
    const assignedTo = typeof assignedObj === "string"
      ? assignedObj
      : isRecord(assignedObj) && typeof assignedObj.displayName === "string"
        ? assignedObj.displayName
        : typeof item.assignedTo === "string"
          ? item.assignedTo
          : undefined
    const changedRaw = typeof fields["System.ChangedDate"] === "string"
      ? fields["System.ChangedDate"]
      : typeof item.changedDate === "string"
        ? item.changedDate
        : "2026-01-01"
    const parentId = typeof fields["System.Parent"] === "number"
      ? fields["System.Parent"]
      : typeof item.parentId === "number"
        ? item.parentId
        : undefined
    const description = typeof fields["System.Description"] === "string"
      ? fields["System.Description"].replace(/<[^>]+>/g, " ").trim()
      : typeof item.description === "string"
        ? item.description.trim()
        : undefined

    out.push({
      id,
      type,
      title: title.trim(),
      state,
      assignedTo: assignedTo?.trim() || undefined,
      changedDate: changedRaw.slice(0, 10),
      parentId,
      description,
    })
  }
  return out
}

async function readFromExportFolder(folder: string): Promise<AdoWorkItem[]> {
  const entries = await fs.readdir(folder, { withFileTypes: true }).catch(() => [])
  const out: AdoWorkItem[] = []
  for (const e of entries) {
    if (!e.isFile() || !e.name.toLowerCase().endsWith(".json")) continue
    const raw = await fs.readFile(path.join(folder, e.name), "utf8").catch(() => "")
    if (!raw) continue
    try {
      out.push(...parseWorkItems(JSON.parse(raw)))
    } catch {
      // Ignore malformed JSON file.
    }
  }
  return out
}

async function fetchFromAzureDevOps(
  orgUrl: string,
  projectName: string,
  pat: string,
  sinceIso: string,
): Promise<AdoWorkItem[]> {
  const base = orgUrl.replace(/\/+$/, "")
  const auth = Buffer.from(`:${pat}`).toString("base64")
  const wiqlRes = await fetch(
    `${base}/${encodeURIComponent(projectName)}/_apis/wit/wiql?api-version=7.1`,
    {
      method: "POST",
      headers: {
        Authorization: `Basic ${auth}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        query: `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = '${projectName.replace(/'/g, "''")}' AND [System.ChangedDate] >= '${sinceIso}' ORDER BY [System.ChangedDate] DESC`,
      }),
    },
  )
  if (!wiqlRes.ok) {
    throw new Error(`Azure DevOps WIQL query failed (HTTP ${wiqlRes.status})`)
  }
  const wiqlJson = (await wiqlRes.json()) as { workItems?: Array<{ id: number }> }
  const ids = (wiqlJson.workItems ?? []).map((w) => w.id)
  const out: AdoWorkItem[] = []
  // The work item API accepts at most 200 ids per request.
  for (let i = 0; i < ids.length; i += 200) {
    const batch = ids.slice(i, i + 200)
    const itemsRes = await fetch(
      `${base}/${encodeURIComponent(projectName)}/_apis/wit/workitems?ids=${batch.join(",")}&$expand=relations&api-version=7.1`,
      {
        headers: { Authorization: `Basic ${auth}` },
      },
    )
    if (!itemsRes.ok) {
      throw new Error(`Azure DevOps workitems fetch failed (HTTP ${itemsRes.status})`)
    }
    out.push(...parseWorkItems(await itemsRes.json()))
  }
  return out
}

async function syncAzureDevOps(ctx: PluginRunContext) {
  const common = readCommonConnectorConfig(ctx, ["exportFolder", "sourceFolder"])
  const orgUrl = typeof ctx.config.organizationUrl === "string" ? ctx.config.organizationUrl.trim() : ""
  const projectName = typeof ctx.config.projectName === "string" ? ctx.config.projectName.trim() : ""
  const pat = ctx.credentials.patSecret ?? ""
  const fixture = Array.isArray(ctx.input.fixtureWorkItems) ? ctx.input.fixtureWorkItems : null

  const prevState = await ctx.state.read()
  const lastSynced = typeof prevState.lastSyncedDate === "string" ? prevState.lastSyncedDate : ""
  // After the first run only items changed since the last run are fetched (with a day of overlap).
  const sinceIso = lastSynced
    ? new Date(Date.parse(lastSynced) - 86_400_000).toISOString().slice(0, 10)
    : new Date(Date.now() - common.lookbackDays * 86_400_000).toISOString().slice(0, 10)
  const noFetch = ctx.command === "re-render"
  let fetched: AdoWorkItem[] = []

  if (noFetch) {
    fetched = []
  } else if (fixture) {
    fetched = parseWorkItems(fixture)
  } else if (common.sourceFolder) {
    fetched = await readFromExportFolder(common.sourceFolder)
  } else if (orgUrl && projectName && pat) {
    fetched = await fetchFromAzureDevOps(orgUrl, projectName, pat, sinceIso)
  } else {
    throw new PluginConfigurationError(
      "Configure Azure DevOps organization URL, project name, and PAT (or pick an offline export folder) in Settings, Activity, Azure DevOps Work Items Connector.",
    )
  }

  // A fetch returns only recently changed items; the cache holds everything seen so far.
  const cached = new Map((await ctx.staging.list<AdoWorkItem>()).map((s) => [s.data.id, s.data]))
  for (const item of fetched) {
    const merged = mergeWorkItem(cached.get(item.id), item)
    cached.set(item.id, merged)
    if (!ctx.dryRun) {
      await ctx.staging.write({ id: String(item.id), latestIso: merged.changedDate, data: merged })
    }
  }
  const items = Array.from(cached.values()).sort((a, b) => a.id - b.id)

  const childrenByParent = new Map<number, AdoWorkItem[]>()
  for (const item of items) {
    if (item.parentId) {
      const list = childrenByParent.get(item.parentId) ?? []
      list.push(item)
      childrenByParent.set(item.parentId, list)
    }
  }

  const records: PluginSourceRecord[] = []
  const openItems: AdoWorkItem[] = []
  for (const item of items) {
    if (!/closed|done|resolved|removed/i.test(item.state)) {
      openItems.push(item)
    }
    const children = childrenByParent.get(item.id) ?? []
    const people = Array.from(
      new Set([item.assignedTo, ...children.map((c) => c.assignedTo)].filter((x): x is string => Boolean(x))),
    )
    const lines = [
      "---",
      "type: work-item",
      "connector: azure-devops",
      `title: "${item.type} #${item.id}: ${item.title.replace(/"/g, '\\"')}"`,
      `date: ${item.changedDate}`,
      `state: "${item.state}"`,
      `data_class: ${common.dataClass}`,
      ...(people.length > 0 ? [`people: [${people.map((p) => `"${p.replace(/"/g, '\\"')}"`).join(", ")}]`] : []),
      "tags: [work-item, azure-devops]",
      "---",
      "",
      `# ${item.type} #${item.id}: ${item.title}`,
      "",
      `- State: **${item.state}**`,
      ...(item.assignedTo ? [`- Assigned to: ${item.assignedTo}`] : []),
      ...(item.description ? ["", item.description] : []),
      ...(item.stateHistory && item.stateHistory.length > 0
        ? ["", "## State changes", "", ...item.stateHistory.map((h) => `- ${h.date}: ${h.state}`)]
        : []),
      ...(children.length > 0
        ? ["", "## Child items", "", ...children.map((c) => `- #${c.id} [${c.type}] ${c.title} (${c.state})`)]
        : []),
    ]
    records.push({
      id: `ado:${item.id}`,
      title: `${item.type} #${item.id}: ${item.title}`,
      date: item.changedDate,
      relativePath: `work-items/wi-${item.id}-${slugify(item.title)}.md`,
      dataClass: common.dataClass,
      tags: ["work-item", "azure-devops"],
      people,
      content: `${lines.join("\n").trimEnd()}\n`,
    })
  }

  if (openItems.length > 0) {
    const snapLines = [
      "---",
      "type: work-items-snapshot",
      "connector: azure-devops",
      'title: "Open Work Items Snapshot"',
      `date: ${new Date().toISOString().slice(0, 10)}`,
      `data_class: ${common.dataClass}`,
      "tags: [work-item, snapshot]",
      "---",
      "",
      "# Open Work Items Snapshot",
      "",
      ...openItems.map((w) => `- #${w.id} [${w.type}] **${w.title}** (${w.state}${w.assignedTo ? ` — ${w.assignedTo}` : ""})`),
    ]
    records.push({
      id: "ado:open-snapshot",
      title: "Open Work Items Snapshot",
      date: new Date().toISOString().slice(0, 10),
      relativePath: "work-items/open-work-snapshot.md",
      dataClass: common.dataClass,
      tags: ["work-item", "snapshot"],
      content: `${snapLines.join("\n").trimEnd()}\n`,
    })
  }

  // Triage: the open-items snapshot is already a summary and skips it. Work items the triage leaves out
  // still exist in Azure DevOps, so they are named as present and their earlier files are not deleted.
  const workItemRecords = records.filter((r) => r.id !== "ado:open-snapshot")
  const byItemId = new Map(items.map((i) => [`ado:${i.id}`, i]))
  let submitted = records
  const presentIds: string[] = []
  if (workItemRecords.length > 0 && !ctx.dryRun) {
    const { decisions } = await ctx.sources.triage({
      useAi: common.useAiTriage,
      promptId: "triage",
      candidates: workItemRecords.map((r) => {
        const item = byItemId.get(r.id)
        return {
          id: r.id,
          title: r.title,
          content: r.content,
          date: r.date,
          relativePath: r.relativePath,
          dataClass: r.dataClass,
          tags: r.tags,
          people: r.people,
          // A state change or a new child item makes the item worth judging again.
          messageCount: 1 + (item?.stateHistory?.length ?? 0) + (childrenByParent.get(item?.id ?? -1)?.length ?? 0),
          group: item?.parentId ? `parent:${item.parentId}` : item?.type,
          facts: item ? [`Type: ${item.type}`, `State: ${item.state}`] : undefined,
          digestLine: item ? `${item.type} #${item.id} (${item.state}): ${item.title}` : r.title,
        }
      }),
    })
    const byId = new Map(decisions.map((d) => [d.id, d]))
    submitted = records.flatMap((r) => {
      const d = byId.get(r.id)
      if (!d) return [r]
      if (d.action !== "high") {
        presentIds.push(r.id)
        return []
      }
      return [{ ...r, content: d.inShortBlock ? `${d.inShortBlock}\n\n${d.redactedContent}` : d.redactedContent }]
    })
  }

  return submitConnectorBatch(ctx, {
    records: submitted,
    presentIds,
    checkpoint: `ado:${items.length}`,
    listingMode: "full",
    completeListing: true,
    confirmLargeDelete: common.confirmLargeDelete,
    itemLabel: "work item",
    totalSourceItems: items.length,
    extraStats: { workItems: items.length, fetched: fetched.length },
    nextState: noFetch
      ? undefined
      : {
          workItemsSynced: items.length,
          syncedAt: new Date().toISOString(),
          lastSyncedDate: new Date().toISOString().slice(0, 10),
        },
  })
}

startPluginWorker(
  definePlugin({
    healthCheck: () => ({ healthy: true }),
    commands: {
      run: syncAzureDevOps,
      "re-render": syncAzureDevOps,
      preview: syncAzureDevOps,
    },
  }),
)
