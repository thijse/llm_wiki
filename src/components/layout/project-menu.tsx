/**
 * The project name at the top of the main screen. Clicking it folds down a list of recent projects, so the
 * user can open another project in one click; the last entry opens the full project screen.
 *
 * The full path is only shown as a tooltip, to keep the header short.
 */
import { useEffect, useRef, useState } from "react"
import { ChevronDown, FolderOpen, ArrowLeftRight } from "lucide-react"
import { useTranslation } from "react-i18next"
import { getRecentProjects } from "@/lib/project-store"
import { normalizePath } from "@/lib/path-utils"
import type { WikiProject } from "@/types/wiki"

interface ProjectMenuProps {
  project: WikiProject | null
  onSelectProject: (project: WikiProject) => void
  onShowAllProjects: () => void
}

/** Shows the current project name and, when opened, the other recent projects. */
export function ProjectMenu({ project, onSelectProject, onShowAllProjects }: ProjectMenuProps) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [others, setOthers] = useState<WikiProject[]>([])
  const rootRef = useRef<HTMLDivElement>(null)

  // Load the recent list each time the menu opens, so a project added elsewhere shows up.
  useEffect(() => {
    if (!open) return
    let cancelled = false
    const current = project ? normalizePath(project.path) : ""
    getRecentProjects()
      .then((recents) => {
        if (!cancelled) setOthers(recents.filter((p) => normalizePath(p.path) !== current))
      })
      .catch((err: unknown) => {
        console.warn("Could not load the recent projects:", err)
        if (!cancelled) setOthers([])
      })
    return () => {
      cancelled = true
    }
  }, [open, project])

  // Close the menu on a click outside it or on Escape.
  useEffect(() => {
    if (!open) return
    const onPointer = (e: PointerEvent) => {
      if (rootRef.current && e.target instanceof Node && !rootRef.current.contains(e.target)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false)
    }
    document.addEventListener("pointerdown", onPointer)
    document.addEventListener("keydown", onKey)
    return () => {
      document.removeEventListener("pointerdown", onPointer)
      document.removeEventListener("keydown", onKey)
    }
  }, [open])

  return (
    <div ref={rootRef} className="relative min-w-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex min-w-0 items-center gap-2 rounded px-1.5 py-0.5 text-sm transition-colors hover:bg-accent"
        title={project?.path}
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <FolderOpen className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span className="truncate font-medium">{project?.name}</span>
        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      </button>
      {open && (
        <div
          role="menu"
          className="absolute left-0 top-full z-50 mt-1 max-h-80 w-72 overflow-y-auto rounded-md border bg-popover p-1 text-sm shadow-md"
        >
          {others.length === 0 ? (
            <div className="px-2 py-1.5 text-xs text-muted-foreground">{t("nav.noOtherProjects")}</div>
          ) : (
            others.map((p) => (
              <button
                key={p.path}
                type="button"
                role="menuitem"
                title={p.path}
                onClick={() => {
                  setOpen(false)
                  onSelectProject(p)
                }}
                className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-accent"
              >
                <FolderOpen className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                <span className="truncate">{p.name}</span>
              </button>
            ))
          )}
          <div className="my-1 border-t" />
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false)
              onShowAllProjects()
            }}
            className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <ArrowLeftRight className="h-3.5 w-3.5 shrink-0" />
            {t("nav.allProjects")}
          </button>
        </div>
      )}
    </div>
  )
}
