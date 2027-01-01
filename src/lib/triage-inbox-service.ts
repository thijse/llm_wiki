/**
 * Settles items in the triage inbox, the list of imported items the triage
 * step was unsure about. The user's choice is saved as a verdict that later
 * runs reuse. A valuable work item is then added as a source, and a less
 * valuable one goes to the triage digest page. It also reads and saves the
 * exclusion rules file for the triage screen.
 */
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

/** Returns the items waiting for the user's decision. */
export async function getTriageInboxItems(projectPath: string): Promise<TriageInboxItem[]> {
  return loadTriageInbox(projectPath)
}

/**
 * Saves the user's choice as a locked verdict and removes the item from the inbox. A high-value work item
 * is submitted as a source, a low-value one is added to the digest; returns the items still waiting.
 */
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
    // The group and category let this choice guide the model on similar items later.
    group: prev?.group,
    category: target?.category ?? prev?.category,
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
        summary: digestSummary(verdict.knowledge, target.content, target.digestLine),
      },
    ])
  }

  return remaining
}

/** Returns the exclusion file's text for editing together with the patterns it holds. */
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

/** Saves the edited exclusion file and returns its final text and patterns. */
export async function saveExcludeFileState(
  projectPath: string,
  text: string,
): Promise<{ text: string; patterns: string[] }> {
  return saveSourceExclusionsText(projectPath, text)
}
