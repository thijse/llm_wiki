/**
 * The people review page. A librarian (a background helper that tidies the wiki) finds names of people in
 * the pages, and this page lists the names it could not match to a person page on its own.
 *
 * For each name the user can link it to an existing person, create a new person page, save the name as
 * another name (alias) of a person, or ignore it. Other tabs show the directory of known people with their
 * aliases, and the rules file, which the user can edit directly. The user can also start the name check.
 */
import { useCallback, useEffect, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import {
  BookOpen,
  Check,
  CheckCircle2,
  FileCode2,
  FileText,
  Loader2,
  Play,
  Plus,
  Settings2,
  Trash2,
  UserPlus,
  Users,
  X,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { CommentedJsonFileEditor } from "@/components/settings/sections/commented-json-file-editor"
import {
  fetchPeopleResolverSnapshot,
  readPeopleManagedFile,
  runLibrarian,
  savePeopleManagedFile,
  submitPeopleReviewDecision,
  type PeopleResolverSnapshot,
} from "@/lib/librarian-client"
import { normalizePath } from "@/lib/path-utils"
import { refreshProjectFileTree } from "@/lib/project-file-tree-refresh"
import {
  extractPeopleReviewMeta,
  isPeopleReviewItem,
  type ReviewItem,
} from "@/lib/review-items"
import { requestSettingsSection } from "@/lib/settings-nav"
import { useReviewStore } from "@/stores/review-store"
import { useRunStore } from "@/stores/run-store"
import { useWikiStore } from "@/stores/wiki-store"

type PeopleSubTab = "decisions" | "directory" | "rules-file"

/** Draws the people review page with its tabs and sends the user's decisions to the librarian. */
export function PeopleReviewView() {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const openPathInPreview = useWikiStore((s) => s.openPathInPreview)
  const allItems = useReviewStore((s) => s.items)
  const clearResolved = useReviewStore((s) => s.clearResolved)
  const runs = useRunStore((s) => s.runs)

  const [subTab, setSubTab] = useState<PeopleSubTab>("decisions")
  const [snapshot, setSnapshot] = useState<PeopleResolverSnapshot | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [globalAliasChecks, setGlobalAliasChecks] = useState<Record<string, boolean>>({})
  const [mapExistingSelection, setMapExistingSelection] = useState<Record<string, string>>({})
  const [newAliasText, setNewAliasText] = useState("")
  const [newAliasTarget, setNewAliasTarget] = useState("")

  const peopleItems = useMemo(() => allItems.filter(isPeopleReviewItem), [allItems])
  const pending = useMemo(() => peopleItems.filter((i) => !i.resolved), [peopleItems])
  const resolved = useMemo(() => peopleItems.filter((i) => i.resolved), [peopleItems])

  const newPersonItems = useMemo(
    () => pending.filter((i) => extractPeopleReviewMeta(i)?.kind === "new-person"),
    [pending],
  )

  const resolverRunning = useMemo(
    () =>
      Boolean(
        project &&
          runs.some(
            (r) =>
              r.activity === "people-name-resolver" &&
              r.state === "running" &&
              normalizePath(r.projectPath) === normalizePath(project.path),
          ),
      ),
    [project, runs],
  )

  const loadSnapshot = useCallback(async () => {
    if (!project?.path) {
      setSnapshot(null)
      return
    }
    try {
      const snap = await fetchPeopleResolverSnapshot(project.path)
      setSnapshot(snap)
      if (snap.people.length > 0) {
        setNewAliasTarget((prev) => prev || snap.people[0].relNoExt)
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [project?.path])

  useEffect(() => {
    loadSnapshot().catch(() => undefined)
  }, [loadSnapshot, runs.length, pending.length])

  const openRelPage = useCallback(
    (relPath: string) => {
      if (!project) return
      const pp = normalizePath(project.path)
      const clean = relPath.replace(/^\/+/, "")
      const full = clean.startsWith("wiki/") || clean.startsWith("raw/") ? `${pp}/${clean}` : `${pp}/wiki/${clean}`
      openPathInPreview(full.endsWith(".md") ? full : `${full}.md`)
    },
    [openPathInPreview, project],
  )

  const handleRunResolver = useCallback(() => {
    if (!project || resolverRunning) return
    setError(null)
    runLibrarian(project.path, "people-name-resolver", "manual")
      .then(() => loadSnapshot())
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
  }, [loadSnapshot, project, resolverRunning])

  const handleOpenSettings = useCallback(() => {
    requestSettingsSection("activity", "people-name-resolver")
    setActiveView("settings")
  }, [setActiveView])

  const applyDecision = useCallback(
    async (busyKey: string, fn: () => Promise<PeopleResolverSnapshot>) => {
      if (!project) return
      setBusyId(busyKey)
      setError(null)
      try {
        const nextSnap = await fn()
        setSnapshot(nextSnap)
        await refreshProjectFileTree(normalizePath(project.path), {
          projectId: project.id,
          bumpDataVersion: true,
        }).catch(() => undefined)
      } catch (e: unknown) {
        setError(e instanceof Error ? e.message : String(e))
      } finally {
        setBusyId(null)
      }
    },
    [project],
  )

  const handleCreateAllNewPeople = useCallback(async () => {
    if (!project || newPersonItems.length === 0) return
    await applyDecision("batch-create-people", async () => {
      let latest: PeopleResolverSnapshot | null = null
      for (const item of newPersonItems) {
        const meta = extractPeopleReviewMeta(item)
        if (!meta) continue
        latest = await submitPeopleReviewDecision(project.path, {
          kind: "create-person",
          reviewId: item.id,
          fullName: meta.mention,
          emails: meta.discoveredEmails,
          pagePaths: item.affectedPages ?? [],
        })
      }
      return latest ?? fetchPeopleResolverSnapshot(project.path)
    })
  }, [applyDecision, newPersonItems, project])

  const handleAddManualAlias = useCallback(() => {
    if (!project || !newAliasText.trim() || !newAliasTarget) return
    const alias = newAliasText.trim()
    applyDecision("add-manual-alias", async () => {
      const snap = await submitPeopleReviewDecision(project.path, {
        kind: "add-alias",
        mention: alias,
        targetRelNoExt: newAliasTarget,
      })
      setNewAliasText("")
      return snap
    }).catch(() => undefined)
  }, [applyDecision, newAliasTarget, newAliasText, project])

  if (!project) {
    return (
      <div className="flex h-full items-center justify-center p-8 text-sm text-muted-foreground">
        {t("activityPage.noProject")}
      </div>
    )
  }

  const peopleCount = snapshot?.people.length ?? 0
  const rulesCount = snapshot?.rules.length ?? 0

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setSubTab("decisions")}
            className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
              subTab === "decisions"
                ? "bg-primary text-primary-foreground"
                : "bg-muted/60 text-muted-foreground hover:text-foreground"
            }`}
          >
            <Users className="h-3.5 w-3.5" />
            {t("peopleReview.needsReviewTab", { count: pending.length })}
          </button>
          <button
            type="button"
            onClick={() => setSubTab("directory")}
            className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
              subTab === "directory"
                ? "bg-primary text-primary-foreground"
                : "bg-muted/60 text-muted-foreground hover:text-foreground"
            }`}
          >
            <BookOpen className="h-3.5 w-3.5" />
            {t("peopleReview.directoryRulesTab", { people: peopleCount, rules: rulesCount })}
          </button>
          <button
            type="button"
            onClick={() => setSubTab("rules-file")}
            className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
              subTab === "rules-file"
                ? "bg-primary text-primary-foreground"
                : "bg-muted/60 text-muted-foreground hover:text-foreground"
            }`}
          >
            <FileCode2 className="h-3.5 w-3.5" />
            {t("settings.sections.plugins.peopleRulesTab")}
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          <Button
            size="sm"
            variant="outline"
            disabled={resolverRunning}
            onClick={handleRunResolver}
            className="h-7 text-xs"
          >
            {resolverRunning ? (
              <Loader2 className="mr-1 h-3 w-3 animate-spin" />
            ) : (
              <Play className="mr-1 h-3 w-3" />
            )}
            {t("peopleReview.runNow")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={handleOpenSettings}
            className="h-7 text-xs"
          >
            <Settings2 className="mr-1 h-3.5 w-3.5" />
            {t("activityPage.settings")}
          </Button>
          {resolved.length > 0 && subTab === "decisions" && (
            <Button size="sm" variant="ghost" onClick={clearResolved} className="h-7 text-xs">
              <Trash2 className="mr-1 h-3 w-3" />
              {t("review.clearResolved")}
            </Button>
          )}
        </div>
      </div>

      {error && (
        <div className="border-b bg-destructive/10 px-4 py-2 text-xs text-destructive">
          {error}
        </div>
      )}

      {subTab === "decisions" ? (
        <div className="flex-1 overflow-y-auto">
          {newPersonItems.length > 1 && (
            <div className="flex items-center justify-between gap-2 border-b bg-muted/25 px-4 py-2 text-xs">
              <span className="text-muted-foreground">
                {t("peopleReview.batchNewPeopleHint", { count: newPersonItems.length })}
              </span>
              <Button
                size="sm"
                variant="outline"
                disabled={busyId !== null}
                onClick={handleCreateAllNewPeople}
                className="h-7 text-xs"
              >
                <UserPlus className="mr-1 h-3 w-3" />
                {t("peopleReview.createAllNewPeople", { count: newPersonItems.length })}
              </Button>
            </div>
          )}

          {pending.length === 0 && resolved.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 p-10 text-center text-sm text-muted-foreground">
              <CheckCircle2 className="h-8 w-8 text-muted-foreground/30" />
              <p>{t("peopleReview.empty")}</p>
            </div>
          ) : (
            <div className="flex flex-col gap-2.5 p-3">
              {pending.map((item) => (
                <PeopleDecisionCard
                  key={item.id}
                  item={item}
                  allPeople={snapshot?.people ?? []}
                  busy={busyId === item.id}
                  saveGlobal={globalAliasChecks[item.id] === true}
                  onToggleSaveGlobal={(checked) =>
                    setGlobalAliasChecks((prev) => ({ ...prev, [item.id]: checked }))
                  }
                  selectedExistingRelNoExt={
                    mapExistingSelection[item.id] ?? snapshot?.people[0]?.relNoExt ?? ""
                  }
                  onSelectExistingRelNoExt={(val) =>
                    setMapExistingSelection((prev) => ({ ...prev, [item.id]: val }))
                  }
                  onOpenPage={openRelPage}
                  onLink={(mention, targetRelNoExt, pagePaths, saveGlobalAlias) =>
                    applyDecision(item.id, () =>
                      submitPeopleReviewDecision(project.path, {
                        kind: "link",
                        reviewId: item.id,
                        mention,
                        targetRelNoExt,
                        pagePaths,
                        saveGlobalAlias,
                      }),
                    )
                  }
                  onCreatePerson={(fullName, emails, pagePaths) =>
                    applyDecision(item.id, () =>
                      submitPeopleReviewDecision(project.path, {
                        kind: "create-person",
                        reviewId: item.id,
                        fullName,
                        emails,
                        pagePaths,
                      }),
                    )
                  }
                  onMapToExisting={(mention, targetRelNoExt, pagePaths) =>
                    applyDecision(item.id, () =>
                      submitPeopleReviewDecision(project.path, {
                        kind: "map-to-existing",
                        reviewId: item.id,
                        mention,
                        targetRelNoExt,
                        pagePaths,
                      }),
                    )
                  }
                  onIgnore={(mention, scopePage) =>
                    applyDecision(item.id, () =>
                      submitPeopleReviewDecision(project.path, {
                        kind: "ignore",
                        reviewId: item.id,
                        mention,
                        scopePage,
                      }),
                    )
                  }
                />
              ))}

              {resolved.length > 0 && (
                <>
                  <div className="my-2 text-center text-xs text-muted-foreground">
                    {t("review.resolvedDivider")}
                  </div>
                  {resolved.map((item) => (
                    <div key={item.id} className="rounded-lg border p-3 text-xs opacity-60">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium">{item.title}</span>
                        <span className="inline-flex items-center gap-1 text-emerald-600">
                          <Check className="h-3 w-3" />
                          {item.resolvedAction}
                        </span>
                      </div>
                    </div>
                  ))}
                </>
              )}
            </div>
          )}
        </div>
      ) : subTab === "rules-file" ? (
        <div className="flex-1 overflow-y-auto p-4">
          <CommentedJsonFileEditor
            title={t("settings.sections.plugins.peopleRulesEditorTitle")}
            filePathLabel=".llm-wiki/people-rules.json"
            description={t("settings.sections.plugins.peopleRulesEditorDesc")}
            hoverHelp={t("settings.sections.plugins.peopleRulesEditorHover")}
            defaultOpen
            loadFile={() => readPeopleManagedFile(project.path, "people-rules")}
            saveFile={(nextText) => savePeopleManagedFile(project.path, "people-rules", nextText)}
            onSaved={() => {
              loadSnapshot().catch(() => undefined)
            }}
          />
        </div>
      ) : (
        <div className="flex-1 space-y-5 overflow-y-auto p-4">
          {/* Add custom alias rule */}
          {snapshot && snapshot.people.length > 0 && (
            <div className="space-y-2 rounded-lg border bg-muted/20 p-3">
              <p className="text-xs font-semibold">{t("peopleReview.addAliasHeading")}</p>
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  value={newAliasText}
                  onChange={(e) => setNewAliasText(e.target.value)}
                  placeholder={t("peopleReview.aliasPlaceholder")}
                  className="h-8 w-56 text-xs"
                />
                <select
                  value={newAliasTarget}
                  onChange={(e) => setNewAliasTarget(e.target.value)}
                  className="flex h-8 rounded-md border bg-background px-2.5 text-xs"
                >
                  {snapshot.people.map((p) => (
                    <option key={p.slug} value={p.relNoExt}>
                      {p.title} ({p.relPath})
                    </option>
                  ))}
                </select>
                <Button
                  size="sm"
                  disabled={!newAliasText.trim() || busyId !== null}
                  onClick={handleAddManualAlias}
                  className="h-8 text-xs"
                >
                  <Plus className="mr-1 h-3.5 w-3.5" />
                  {t("peopleReview.addAliasButton")}
                </Button>
              </div>
            </div>
          )}

          {/* Base person pages */}
          <div className="space-y-2">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              {t("peopleReview.basePagesHeading", { count: peopleCount })}
            </h3>
            {peopleCount === 0 ? (
              <p className="text-xs text-muted-foreground">{t("peopleReview.noBasePages")}</p>
            ) : (
              <div className="grid gap-2 sm:grid-cols-2">
                {snapshot?.people.map((person) => (
                  <div key={person.slug} className="space-y-1.5 rounded-lg border p-3 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => openRelPage(person.relPath)}
                        className="inline-flex items-center gap-1.5 font-semibold text-primary hover:underline"
                      >
                        <FileText className="h-3.5 w-3.5 shrink-0" />
                        {person.title}
                      </button>
                      <span className="font-mono text-[11px] text-muted-foreground">
                        {person.relPath}
                      </span>
                    </div>
                    {person.shortBio && (
                      <p className="line-clamp-2 text-muted-foreground">{person.shortBio}</p>
                    )}
                    {person.aliases.length > 0 && (
                      <p className="text-muted-foreground">
                        <span className="font-medium text-foreground">
                          {t("peopleReview.aliasesLabel")}:
                        </span>{" "}
                        {person.aliases.join(", ")}
                      </p>
                    )}
                    {person.emails.length > 0 && (
                      <p className="text-muted-foreground">
                        <span className="font-medium text-foreground">Email:</span>{" "}
                        {person.emails.join(", ")}
                      </p>
                    )}
                    {person.expertiseTopics.length > 0 && (
                      <p className="text-muted-foreground">
                        <span className="font-medium text-foreground">
                          {t("peopleReview.topicsLabel")}:
                        </span>{" "}
                        {person.expertiseTopics.join(", ")}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Learned & user rules */}
          {snapshot && snapshot.rules.length > 0 && (
            <div className="space-y-2">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                {t("peopleReview.rulesHeading", { count: snapshot.rules.length })}
              </h3>
              <div className="divide-y rounded-lg border text-xs">
                {snapshot.rules.map((rule) => (
                  <div
                    key={rule.id}
                    className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono font-semibold">{rule.mention}</span>
                        <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] uppercase">
                          {rule.source}
                        </span>
                        {rule.kind === "ignore" ? (
                          <span className="text-muted-foreground">
                            {t("peopleReview.ignoredRuleLabel")}
                          </span>
                        ) : (
                          <span className="text-primary">{rule.targetRelNoExt}</span>
                        )}
                        {rule.scopePage && (
                          <span className="text-muted-foreground">({rule.scopePage})</span>
                        )}
                      </div>
                      {rule.reason && <p className="text-[11px] text-muted-foreground">{rule.reason}</p>}
                    </div>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busyId !== null}
                      onClick={() =>
                        applyDecision(`del-${rule.id}`, () =>
                          submitPeopleReviewDecision(project.path, {
                            kind: "delete-rule",
                            ruleId: rule.id,
                          }),
                        )
                      }
                      className="h-7 px-2 text-muted-foreground hover:text-destructive"
                    >
                      <X className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/** One name to decide on: a new person to create, or a name that could match several people, with the pages it appears on. */
function PeopleDecisionCard({
  item,
  allPeople,
  busy,
  saveGlobal,
  onToggleSaveGlobal,
  selectedExistingRelNoExt,
  onSelectExistingRelNoExt,
  onOpenPage,
  onLink,
  onCreatePerson,
  onMapToExisting,
  onIgnore,
}: {
  item: ReviewItem
  allPeople: PeopleResolverSnapshot["people"]
  busy: boolean
  saveGlobal: boolean
  onToggleSaveGlobal: (checked: boolean) => void
  selectedExistingRelNoExt: string
  onSelectExistingRelNoExt: (val: string) => void
  onOpenPage: (relPath: string) => void
  onLink: (mention: string, targetRelNoExt: string, pagePaths: string[], saveGlobalAlias: boolean) => void
  onCreatePerson: (fullName: string, emails: string[] | undefined, pagePaths: string[]) => void
  onMapToExisting: (mention: string, targetRelNoExt: string, pagePaths: string[]) => void
  onIgnore: (mention: string, scopePage?: string) => void
}) {
  const { t } = useTranslation()
  const meta = extractPeopleReviewMeta(item)
  if (!meta) return null

  if (meta.kind === "new-person") {
    const pages = item.affectedPages ?? []
    return (
      <div className="space-y-2.5 rounded-lg border p-3 text-sm">
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-2">
            <UserPlus className="h-4 w-4 shrink-0 text-purple-500" />
            <span className="font-medium">{item.title}</span>
          </div>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => onIgnore(meta.mention)}
            className="h-6 px-1.5 text-xs text-muted-foreground"
          >
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>

        <p className="text-xs text-muted-foreground">{item.description}</p>

        {pages.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <span className="text-muted-foreground">{t("review.affectedPages")}:</span>
            {pages.slice(0, 6).map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => onOpenPage(p)}
                className="rounded border bg-muted/30 px-1.5 py-0.5 font-mono text-[11px] text-primary hover:underline"
              >
                {p}
              </button>
            ))}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button
            size="sm"
            disabled={busy}
            onClick={() => onCreatePerson(meta.mention, meta.discoveredEmails, pages)}
            className="h-7 text-xs"
          >
            <UserPlus className="mr-1 h-3.5 w-3.5" />
            {t("peopleReview.createAndLink")}
          </Button>

          {allPeople.length > 0 && (
            <div className="flex items-center gap-1.5">
              <select
                value={selectedExistingRelNoExt}
                onChange={(e) => onSelectExistingRelNoExt(e.target.value)}
                className="flex h-7 rounded-md border bg-background px-2 text-xs"
              >
                {allPeople.map((p) => (
                  <option key={p.slug} value={p.relNoExt}>
                    {p.title}
                  </option>
                ))}
              </select>
              <Button
                size="sm"
                variant="outline"
                disabled={busy || !selectedExistingRelNoExt}
                onClick={() => onMapToExisting(meta.mention, selectedExistingRelNoExt, pages)}
                className="h-7 text-xs"
              >
                {t("peopleReview.mapAsAlias")}
              </Button>
            </div>
          )}

          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => onIgnore(meta.mention)}
            className="h-7 text-xs text-muted-foreground"
          >
            {t("peopleReview.notAPerson")}
          </Button>
        </div>
      </div>
    )
  }

  // Disambiguate mention card
  const pagePath = meta.pagePath ?? item.affectedPages?.[0] ?? ""
  const candidates = meta.candidates ?? []
  return (
    <div className="space-y-2.5 rounded-lg border p-3 text-sm">
      <div className="flex items-start justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Users className="h-4 w-4 shrink-0 text-blue-500" />
          <span className="font-medium">
            {t("peopleReview.ambiguousTitle", { mention: meta.mention })}
          </span>
          {pagePath && (
            <button
              type="button"
              onClick={() => onOpenPage(pagePath)}
              className="rounded border bg-muted/30 px-1.5 py-0.5 font-mono text-[11px] text-primary hover:underline"
            >
              {pagePath}
            </button>
          )}
        </div>
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => onIgnore(meta.mention, pagePath || undefined)}
          className="h-6 px-1.5 text-xs text-muted-foreground"
        >
          <X className="h-3.5 w-3.5" />
        </Button>
      </div>

      {meta.excerpt && (
        <blockquote className="rounded border-l-2 border-primary/40 bg-muted/25 px-3 py-1.5 text-xs text-muted-foreground">
          "{meta.excerpt}"
        </blockquote>
      )}

      {meta.aiReason && (
        <p className="text-xs italic text-muted-foreground">
          {t("peopleReview.aiNote", { reason: meta.aiReason })}
        </p>
      )}

      {candidates.length > 0 && (
        <div className="space-y-1.5">
          {candidates.map((cand) => (
            <div
              key={cand.slug}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/15 px-2.5 py-1.5 text-xs"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => onOpenPage(`wiki/${cand.relNoExt}.md`)}
                    className="font-semibold text-primary hover:underline"
                  >
                    {cand.title}
                  </button>
                  {cand.aiGuess && (
                    <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-400">
                      AI {cand.aiConfidence ?? 0}%
                    </span>
                  )}
                </div>
                {cand.clueSummary && (
                  <p className="truncate text-[11px] text-muted-foreground">{cand.clueSummary}</p>
                )}
              </div>
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  onLink(meta.mention, cand.relNoExt, pagePath ? [pagePath] : [], saveGlobal)
                }
                className="h-7 shrink-0 text-xs"
              >
                {t("peopleReview.linkToCandidate", { name: cand.title })}
              </Button>
            </div>
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs">
        <label className="flex cursor-pointer items-center gap-1.5 text-muted-foreground">
          <input
            type="checkbox"
            checked={saveGlobal}
            onChange={(e) => onToggleSaveGlobal(e.target.checked)}
            className="h-3.5 w-3.5"
          />
          {t("peopleReview.saveGlobalAlias")}
        </label>

        <div className="flex items-center gap-1.5">
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => onIgnore(meta.mention, pagePath || undefined)}
            className="h-7 text-xs text-muted-foreground"
          >
            {t("peopleReview.leaveUnlinkedHere")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => onIgnore(meta.mention)}
            className="h-7 text-xs text-muted-foreground"
          >
            {t("peopleReview.ignoreEverywhere")}
          </Button>
        </div>
      </div>
    </div>
  )
}
