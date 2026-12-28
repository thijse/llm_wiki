import { workerCall } from "@/commands/worker"
import { stringifyCommentedJson } from "@/lib/commented-json"
import { queueMode } from "@/lib/ingest-queue-client"
import { pushSettingsToWorker } from "@/lib/worker-settings"
import { runListBuilder } from "@/lib/list-builder"
import {
  applyPeopleReviewDecision,
  getPeopleResolverSnapshot,
  runPeopleNameResolver,
  savePeopleResolverConfig,
  type PeopleResolverConfig,
  type PeopleResolverSnapshot,
  type PeopleReviewDecision,
} from "@/lib/people-name-resolver"
import {
  DEFAULT_PEOPLE_RESOLVER_CONFIG,
  PEOPLE_CONFIG_FILE_HEADER,
  PEOPLE_RULES_FILE_HEADER,
  readPeopleResolverConfigFileText,
  readPeopleRulesFileText,
  savePeopleResolverConfigFileText,
  savePeopleRulesFileText,
} from "@/lib/people-rules"
import { runSourceListLinker } from "@/lib/source-list-linker"

export type LibrarianId = "list-builder" | "source-list-linker" | "people-name-resolver" | "hub-review" | "all"
export type { PeopleResolverConfig, PeopleResolverSnapshot, PeopleReviewDecision }

export async function runLibrarian(
  projectPath: string,
  id: LibrarianId = "all",
  trigger?: string,
) {
  if (queueMode() === "worker") {
    await pushSettingsToWorker()
    return workerCall("librarians.run", { projectPath, id, trigger })
  }
  const out: {
    listBuilder?: Awaited<ReturnType<typeof runListBuilder>>
    sourceListLinker?: Awaited<ReturnType<typeof runSourceListLinker>>
    peopleNameResolver?: Awaited<ReturnType<typeof runPeopleNameResolver>>
  } = {}
  if (id === "list-builder" || id === "all") {
    out.listBuilder = await runListBuilder(projectPath, { trigger })
  }
  if (id === "source-list-linker" || id === "all") {
    out.sourceListLinker = await runSourceListLinker(projectPath, { trigger })
  }
  if (id === "people-name-resolver" || id === "all") {
    out.peopleNameResolver = await runPeopleNameResolver(projectPath, { trigger })
  }
  if (id === "hub-review") {
    const { runHubReview } = await import("@/lib/hub-maintenance")
    await runHubReview(projectPath, { trigger })
  }
  return out
}

export async function stopLibrarianRun(): Promise<void> {
  if (queueMode() === "worker") {
    await workerCall("librarians.stop", {})
  }
}

export async function fetchPeopleResolverSnapshot(
  projectPath: string,
): Promise<PeopleResolverSnapshot> {
  if (queueMode() === "worker") {
    return workerCall<PeopleResolverSnapshot>("librarians.getPeopleSnapshot", { projectPath })
  }
  return getPeopleResolverSnapshot(projectPath)
}

export async function updatePeopleResolverConfig(
  projectPath: string,
  config: Partial<PeopleResolverConfig>,
): Promise<PeopleResolverConfig> {
  if (queueMode() === "worker") {
    return workerCall<PeopleResolverConfig>("librarians.savePeopleConfig", { projectPath, config })
  }
  return savePeopleResolverConfig(projectPath, config)
}

export async function submitPeopleReviewDecision(
  projectPath: string,
  decision: PeopleReviewDecision,
): Promise<PeopleResolverSnapshot> {
  if (queueMode() === "worker") {
    return workerCall<PeopleResolverSnapshot>("librarians.applyPeopleDecision", {
      projectPath,
      decision,
    })
  }
  return applyPeopleReviewDecision(projectPath, decision)
}

export type PeopleManagedFileId = "people-rules" | "people-resolver-config"

export async function readPeopleManagedFile(
  projectPath: string,
  fileId: PeopleManagedFileId,
): Promise<{ text: string; defaultText: string }> {
  if (queueMode() === "worker") {
    return workerCall<{ text: string; defaultText: string }>("librarians.readPeopleFile", {
      projectPath,
      fileId,
    })
  }
  if (fileId === "people-rules") {
    return {
      text: await readPeopleRulesFileText(projectPath),
      defaultText: stringifyCommentedJson(
        { version: 1, rules: [] },
        { defaultHeader: PEOPLE_RULES_FILE_HEADER },
      ),
    }
  }
  return {
    text: await readPeopleResolverConfigFileText(projectPath),
    defaultText: stringifyCommentedJson(DEFAULT_PEOPLE_RESOLVER_CONFIG, {
      defaultHeader: PEOPLE_CONFIG_FILE_HEADER,
    }),
  }
}

export async function savePeopleManagedFile(
  projectPath: string,
  fileId: PeopleManagedFileId,
  text: string,
): Promise<{ text: string }> {
  if (queueMode() === "worker") {
    return workerCall<{ text: string }>("librarians.savePeopleFile", {
      projectPath,
      fileId,
      text,
    })
  }
  if (fileId === "people-rules") {
    const saved = await savePeopleRulesFileText(projectPath, text)
    return { text: saved.text }
  }
  const saved = await savePeopleResolverConfigFileText(projectPath, text)
  return { text: saved.text }
}
