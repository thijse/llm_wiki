import { execFile } from "node:child_process"
import * as fs from "node:fs/promises"
import * as path from "node:path"
import { promisify } from "node:util"
import {
  definePlugin,
  discoverFoldersMatching,
  readCommonConnectorConfig,
  requireConfiguredFolders,
  slugify,
  startPluginWorker,
  submitConnectorBatch,
  type PluginRunContext,
  type PluginSourceRecord,
} from "@/plugin-sdk"

const execFileAsync = promisify(execFile)

async function isGitRepo(dir: string): Promise<boolean> {
  const gitStat = await fs.stat(path.join(dir, ".git")).catch(() => null)
  return Boolean(gitStat)
}

async function runGit(repoDir: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", repoDir, ...args], {
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  })
  return stdout
}

/** True for a `date|author|subject` log line of a merge commit or a dependency bot. */
function isNoiseCommit(line: string): boolean {
  const [, author = "", ...subject] = line.split("|")
  const text = subject.join("|").trim()
  return /\[bot\]$|^(dependabot|renovate)\b/i.test(author.trim()) || /^Merge (branch|pull request|remote-tracking branch)\b/.test(text)
}

async function syncGitRepos(ctx: PluginRunContext) {
  const folders = requireConfiguredFolders(ctx, "Git Repositories Connector", [
    "reposFolders",
    "reposRoot",
    "sourceFolder",
  ])
  const common = readCommonConnectorConfig(ctx, ["reposFolders", "reposRoot", "sourceFolder"])
  const authorFilter = typeof ctx.config.authorFilter === "string" ? ctx.config.authorFilter.trim() : ""
  const skipInactive = ctx.config.skipInactiveRepos === true

  const repos = await discoverFoldersMatching(folders, isGitRepo)
  if (ctx.dryRun) {
    return {
      summary: `Preview: discovered ${repos.length} Git repositor${repos.length === 1 ? "y" : "ies"}`,
      stats: { repositories: repos.length },
    }
  }

  const sinceIso = new Date(Date.now() - common.lookbackDays * 86_400_000).toISOString().slice(0, 10)
  const records: PluginSourceRecord[] = []

  for (let i = 0; i < repos.length; i += 1) {
    if (ctx.signal.aborted) return
    const repoDir = repos[i]
    const repoName = path.basename(repoDir)
    ctx.progress({
      message: `Scanning ${i + 1} of ${repos.length}: ${repoName}`,
      completed: i + 1,
      total: repos.length,
    })

    const logArgs = [
      "log",
      `--since=${sinceIso}`,
      "--date=short",
      "--pretty=format:%ad|%an|%s",
      "-n",
      "120",
    ]
    if (authorFilter) logArgs.push(`--author=${authorFilter}`)
    const rawLog = await runGit(repoDir, logArgs).catch(() => "")
    // Rules: merge commits and commits by dependency bots say nothing about the work.
    const commitLines = rawLog.split(/\r?\n/).filter((l) => l.trim() !== "" && !isNoiseCommit(l))
    if (commitLines.length === 0 && (authorFilter || skipInactive)) continue

    const trackedRaw = await runGit(repoDir, ["ls-files"]).catch(() => "")
    const extCounts = new Map<string, number>()
    for (const file of trackedRaw.split(/\r?\n/).filter(Boolean)) {
      const ext = path.extname(file).toLowerCase() || "(no ext)"
      extCounts.set(ext, (extCounts.get(ext) ?? 0) + 1)
    }
    const topExts = Array.from(extCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)

    const readme = await fs.readFile(path.join(repoDir, "README.md"), "utf8").catch(() => "")
    const readmeExcerpt = readme.trim().slice(0, 2_000)

    const contributors = new Set<string>()
    let latestDate = sinceIso
    const formattedCommits: string[] = []
    for (const line of commitLines) {
      const [datePart, authorPart, ...subjParts] = line.split("|")
      if (datePart && datePart > latestDate) latestDate = datePart
      if (authorPart) contributors.add(authorPart.trim())
      formattedCommits.push(`- ${datePart} (${authorPart}): ${subjParts.join("|").trim()}`)
    }

    const slug = slugify(repoName)
    const people = Array.from(contributors).sort()
    const md = [
      "---",
      "type: code",
      "connector: code",
      `title: "Code: ${repoName.replace(/"/g, '\\"')}"`,
      `date: ${latestDate}`,
      `data_class: ${common.dataClass}`,
      ...(people.length > 0 ? [`people: [${people.map((p) => `"${p.replace(/"/g, '\\"')}"`).join(", ")}]`] : []),
      "tags: [code, repository]",
      "---",
      "",
      `# ${repoName}`,
      "",
      `- Commits since ${sinceIso}: ${commitLines.length}`,
      ...(people.length > 0 ? [`- Contributors: ${people.join(", ")}`] : []),
      ...(topExts.length > 0 ? [`- File types: ${topExts.map(([e, n]) => `${e} (${n})`).join(", ")}`] : []),
      "",
      ...(readmeExcerpt ? ["## README excerpt", "", readmeExcerpt, ""] : []),
      ...(formattedCommits.length > 0 ? ["## Recent commits", "", ...formattedCommits, ""] : []),
    ].join("\n")

    records.push({
      id: `git-repo:${slug}`,
      title: `Code: ${repoName}`,
      date: latestDate,
      relativePath: `code/code-${slug}.md`,
      dataClass: common.dataClass,
      tags: ["code"],
      people,
      content: `${md.trimEnd()}\n`,
    })
  }

  return submitConnectorBatch(ctx, {
    records,
    checkpoint: `repos:${records.length}`,
    listingMode: "full",
    completeListing: true,
    confirmLargeDelete: common.confirmLargeDelete,
    itemLabel: "repository",
    totalSourceItems: repos.length,
    extraStats: { repositories: repos.length },
    nextState: {
      repositoriesScanned: repos.length,
      syncedAt: new Date().toISOString(),
    },
  })
}

startPluginWorker(
  definePlugin({
    healthCheck: () => ({ healthy: true }),
    commands: {
      run: syncGitRepos,
      preview: syncGitRepos,
    },
  }),
)
