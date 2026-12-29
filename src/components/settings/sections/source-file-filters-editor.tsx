/**
 * A settings block that decides which files in a source folder are picked up.
 * The user ticks file types and types folders, extensions and name patterns to leave out, plus a size limit.
 */
import { useEffect, useMemo, useState } from "react"
import { ShieldAlert } from "lucide-react"
import { useTranslation } from "react-i18next"
import {
  normalizeSourceFileFilters,
  SOURCE_WATCH_FILE_TYPE_GROUPS,
} from "@/lib/source-watch-config"
import type { SourceFileFilters } from "@/stores/wiki-store"

interface Props {
  filters: SourceFileFilters
  onChange: (next: SourceFileFilters) => void
  disabled: boolean
  /** Says which files these filters decide about. */
  scopeHint: string
}

type ListField = "dirs" | "extensions" | "globs"

/** Splits text typed in a list box at commas and new lines, and drops empty items. */
function updateListValue(value: string): string[] {
  return value
    .split(/[,\n]/)
    .map((item) => item.trim())
    .filter(Boolean)
}

/** Joins list items with commas for showing in a text box. */
function joinList(values: readonly string[]): string {
  return values.join(", ")
}

/** File types, exclusions and the size limit: used by the Sources folder and by the Watched folder. */
export function SourceFileFiltersEditor({ filters, onChange, disabled, scopeHint }: Props) {
  const { t } = useTranslation()
  const config = normalizeSourceFileFilters(filters)
  const selected = useMemo(() => new Set(config.includeExtensions), [config.includeExtensions])
  const [editingList, setEditingList] = useState<ListField | null>(null)
  const [excludeDirsText, setExcludeDirsText] = useState(() => joinList(config.excludeDirs))
  const [excludeExtensionsText, setExcludeExtensionsText] = useState(() => joinList(config.excludeExtensions))
  const [excludeGlobsText, setExcludeGlobsText] = useState(() => joinList(config.excludeGlobs))
  const excludeDirsKey = config.excludeDirs.join("\0")
  const excludeExtensionsKey = config.excludeExtensions.join("\0")
  const excludeGlobsKey = config.excludeGlobs.join("\0")

  useEffect(() => {
    if (editingList !== "dirs") setExcludeDirsText(joinList(config.excludeDirs))
    if (editingList !== "extensions") setExcludeExtensionsText(joinList(config.excludeExtensions))
    if (editingList !== "globs") setExcludeGlobsText(joinList(config.excludeGlobs))
  }, [editingList, excludeDirsKey, excludeExtensionsKey, excludeGlobsKey])

  const update = (patch: Partial<SourceFileFilters>) => {
    onChange(normalizeSourceFileFilters({ ...config, ...patch }))
  }

  const finishListEdit = (field: ListField, value: string) => {
    const normalized = normalizeSourceFileFilters({
      ...config,
      ...(field === "dirs" ? { excludeDirs: updateListValue(value) } : {}),
      ...(field === "extensions" ? { excludeExtensions: updateListValue(value) } : {}),
      ...(field === "globs" ? { excludeGlobs: updateListValue(value) } : {}),
    })
    setEditingList(null)
    if (field === "dirs") setExcludeDirsText(joinList(normalized.excludeDirs))
    if (field === "extensions") setExcludeExtensionsText(joinList(normalized.excludeExtensions))
    if (field === "globs") setExcludeGlobsText(joinList(normalized.excludeGlobs))
  }

  const toggleExtension = (ext: string, checked: boolean) => {
    const next = new Set(config.includeExtensions)
    if (checked) {
      next.add(ext)
    } else {
      next.delete(ext)
    }
    update({ includeExtensions: [...next].sort() })
  }

  return (
    <div className="space-y-4">
      <div className="space-y-4 rounded-lg border border-border/60 bg-muted/20 p-4">
        <div>
          <h3 className="text-sm font-semibold">{t("settings.sections.sourceWatch.fileTypes")}</h3>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{scopeHint}</p>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
            {t("settings.sections.sourceWatch.fileTypesDescription")}
          </p>
        </div>

        <div className="space-y-4">
          {SOURCE_WATCH_FILE_TYPE_GROUPS.map((group) => (
            <div key={group.id} className="space-y-2">
              <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                {t(`settings.sections.sourceWatch.groups.${group.id}`, { defaultValue: group.id })}
              </div>
              <div className="grid grid-cols-3 gap-2 sm:grid-cols-4">
                {group.extensions.map((ext) => (
                  <label
                    key={ext}
                    className="flex items-center gap-2 rounded-md border border-border/60 bg-background px-2 py-1.5 text-xs"
                  >
                    <input
                      type="checkbox"
                      checked={selected.has(ext)}
                      onChange={(event) => toggleExtension(ext, event.target.checked)}
                      disabled={disabled}
                      className="h-3.5 w-3.5"
                    />
                    <span>.{ext}</span>
                  </label>
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>

      <div className="space-y-4 rounded-lg border border-border/60 bg-muted/20 p-4">
        <div className="flex items-center gap-2">
          <ShieldAlert className="h-4 w-4 text-muted-foreground" />
          <h3 className="text-sm font-semibold">{t("settings.sections.sourceWatch.exclusions")}</h3>
        </div>

        <label className="block space-y-1.5">
          <span className="text-xs font-medium">{t("settings.sections.sourceWatch.maxSize")}</span>
          <input
            type="number"
            min={1}
            max={4096}
            value={config.maxFileSizeMb}
            onChange={(event) => update({ maxFileSizeMb: Number(event.target.value) || 1 })}
            disabled={disabled}
            className="w-32 rounded-md border border-input bg-background px-2 py-1 text-sm"
          />
        </label>

        <label className="block space-y-1.5">
          <span className="text-xs font-medium">{t("settings.sections.sourceWatch.excludeDirs")}</span>
          <textarea
            value={excludeDirsText}
            onFocus={() => setEditingList("dirs")}
            onChange={(event) => {
              setExcludeDirsText(event.target.value)
              update({ excludeDirs: updateListValue(event.target.value) })
            }}
            onBlur={() => finishListEdit("dirs", excludeDirsText)}
            placeholder={t("settings.sections.sourceWatch.excludeDirsPlaceholder")}
            disabled={disabled}
            rows={2}
            className="w-full rounded-md border border-input bg-background px-2 py-1 text-sm"
          />
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            {t("settings.sections.sourceWatch.excludeDirsHint")}
          </p>
        </label>

        <label className="block space-y-1.5">
          <span className="text-xs font-medium">{t("settings.sections.sourceWatch.excludeExtensions")}</span>
          <textarea
            value={excludeExtensionsText}
            onFocus={() => setEditingList("extensions")}
            onChange={(event) => {
              setExcludeExtensionsText(event.target.value)
              update({ excludeExtensions: updateListValue(event.target.value) })
            }}
            onBlur={() => finishListEdit("extensions", excludeExtensionsText)}
            placeholder={t("settings.sections.sourceWatch.excludeExtensionsPlaceholder")}
            disabled={disabled}
            rows={2}
            className="w-full rounded-md border border-input bg-background px-2 py-1 text-sm"
          />
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            {t("settings.sections.sourceWatch.excludeExtensionsHint")}
          </p>
        </label>

        <label className="block space-y-1.5">
          <span className="text-xs font-medium">{t("settings.sections.sourceWatch.excludeGlobs")}</span>
          <textarea
            value={excludeGlobsText}
            onFocus={() => setEditingList("globs")}
            onChange={(event) => {
              setExcludeGlobsText(event.target.value)
              update({ excludeGlobs: updateListValue(event.target.value) })
            }}
            onBlur={() => finishListEdit("globs", excludeGlobsText)}
            disabled={disabled}
            rows={2}
            className="w-full rounded-md border border-input bg-background px-2 py-1 text-sm"
          />
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            {t("settings.sections.sourceWatch.excludeGlobsHint")}
          </p>
        </label>
      </div>
    </div>
  )
}
