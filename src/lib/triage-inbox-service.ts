import { loadSourceExclusions, readSourceExclusionsText, saveSourceExclusionsText } from "@/lib/source-exclusions"
import { submitSourceBatch } from "@/lib/source-submission"
import { appendToTriageDigest, digestSummary } from "@/lib/triage-digest"
import {
  formatInShortBlock,
  loadTriageCache,
  loadTriageInbox,
  saveTriageCache,
  saveTriageInbox,
  type TriageInboxItem,
  type TriageScope,
  type TriageValue,
  type TriageVerdict,
} from "@/lib/source-triage"

export type TriageResolutionAction = "work-high" | "work-low" | "personal" | "skip"

export async function getTriageInboxItems(projectPath: string): Promise<TriageInboxItem[]> {
  return loadTriageInbox(projectPath)
}

export async function resolveTriageInboxItem(
  projectPath: string,
  pluginId: string,
  itemId: string,
  action: TriageResolutionAction,
): Promise<TriageInboxItem[]> {
  const [inbox, cache] = await Promise.all([
    loadTriageInbox(projectPath),
    loadTriageCache(projectPath),
  ])
  const key = `${pluginId}::${itemId}`
  const target = inbox.find((x) => x.pluginId === pluginId && x.id === itemId)
  const remaining = inbox.filter((x) => !(x.pluginId === pluginId && x.id === itemId))

  let scope: TriageScope = "work"
  let value: TriageValue = "high"
  if (action === "work-low") {
    scope = "work"
    value = "low"
  } else if (action === "personal") {
    scope = "personal"
    value = "none"
  } else if (action === "skip") {
    scope = "work"
    value = "none"
  }

  const prev = cache[key]
  const verdict: TriageVerdict = {
    id: itemId,
    pluginId,
    title: target?.title ?? prev?.title ?? itemId,
    scope,
    value,
    messageCount: target?.messageCount ?? prev?.messageCount ?? 1,
    attachmentCount: target?.attachmentCount ?? prev?.attachmentCount ?? 0,
    knowledge: target?.knowledge ?? prev?.knowledge,
    asks: prev?.asks,
    peopleRoles: prev?.peopleRoles,
    participants: target?.people ?? prev?.participants,
    by: "user",
    reason: `Resolved by user as ${action}`,
    updatedAt: new Date().toISOString(),
  }
  cache[key] = verdict
  await saveTriageCache(projectPath, cache)
  await saveTriageInbox(projectPath, remaining)

  if (action === "work-high" && target) {
    const inShort = formatInShortBlock(verdict)
    const content = inShort ? `${inShort}\n\n${target.content}` : target.content
    await submitSourceBatch({
      projectPath,
      importerId: pluginId,
      records: [
        {
          id: target.id,
          title: target.title,
          content,
          date: target.date,
          relativePath: target.relativePath,
          dataClass: target.dataClass,
          tags: target.tags,
          people: target.people,
          projects: target.projects,
        },
      ],
    })
  } else if (action === "work-low" && target) {
    await appendToTriageDigest(projectPath, pluginId, [
      {
        id: target.id,
        title: target.title,
        date: target.date,
        dataClass: target.dataClass,
        summary: digestSummary(verdict.knowledge, target.content),
      },
    ])
  }

  return remaining
}

export async function getExcludeFileState(projectPath: string): Promise<{
  text: string
  patterns: string[]
}> {
  const [text, patterns] = await Promise.all([
    readSourceExclusionsText(projectPath),
    loadSourceExclusions(projectPath),
  ])
  return { text, patterns }
}

export async function saveExcludeFileState(
  projectPath: string,
  text: string,
): Promise<{ text: string; patterns: string[] }> {
  return saveSourceExclusionsText(projectPath, text)
}
