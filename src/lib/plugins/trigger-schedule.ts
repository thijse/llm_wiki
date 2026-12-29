/**
 * When an Activity (a built-in job or a plugin) should start on its own: at start-up, every so often,
 * at set clock times, or after other work such as an ingest or page edits. This file holds the types
 * for those triggers and turns saved settings into clean values with safe limits.
 *
 * It also works out when a timer or clock schedule is due, turns a trigger into event subscriptions
 * for the automation engine, and writes short descriptions of a trigger for the screen.
 */
import { isRecord } from "@/rpc/params"
import type { PluginSubscriptionSpec, WikiDomainEventType } from "./manifest"

export type IntervalUnit = "seconds" | "minutes" | "hours" | "days" | "weeks"

export interface IntervalTriggerSpec {
  enabled: boolean
  every: number
  unit: IntervalUnit
}

export type CalendarRecurrence = "daily" | "weekdays" | "weekly" | "monthly"

export interface CalendarTriggerSpec {
  enabled: boolean
  recurrence: CalendarRecurrence
  /** 0 = Sunday through 6 = Saturday (used when recurrence === "weekly"). */
  daysOfWeek?: number[]
  /** 1 through 31 (used when recurrence === "monthly"; clamped to month length). */
  dayOfMonth?: number
  /** Local 24-hour times in "HH:MM" format, e.g. ["09:00", "17:30"]. */
  times: string[]
  /** Start as soon as possible when the latest scheduled slot was missed while closed or asleep. */
  catchUpIfMissed: boolean
}

export interface AfterIngestTriggerSpec {
  enabled: boolean
  /** Cumulative newly ingested sources required before running (1 = every ingest batch). */
  minNewItems: number
}

export interface PagesChangedTriggerSpec {
  enabled: boolean
  /** Cumulative changed wiki pages required before running (1 = every page change batch). */
  minChangedPages: number
  pathPrefixes?: string[]
}

export interface ActivityTriggerConfig {
  /** Run once when a project opens at startup. */
  onStartup?: boolean
  /** Run repeatedly every N seconds, minutes, hours, days, or weeks (persisted across reboots). */
  interval?: IntervalTriggerSpec
  /** Legacy convenience field kept in sync when interval is in minutes. */
  everyMinutes?: number
  /** Run on a clock schedule with daily, weekday, weekly, or monthly recurrence. */
  calendar?: CalendarTriggerSpec
  /** Run after ingest finishes once cumulative new items reach `minNewItems`. */
  afterIngest?: AfterIngestTriggerSpec
  /** Run when new raw source files are imported into `raw/sources/`. */
  onSourceAccepted?: boolean
  /** Run when wiki pages change once cumulative changed pages reach `minChangedPages`. */
  onPagesChanged?: PagesChangedTriggerSpec
  /** Run when review items are resolved in the Review queue. */
  onReviewResolved?: boolean
  /** Run automatically after any of these activities finish. */
  afterActivities?: string[]
}

export interface ActivityTriggerRuntimeState {
  lastRunAt: number
  lastCalendarSlotMs: number
  pendingIngestedItems: number
  pendingChangedPages: string[]
}

/** The trigger state of an Activity that has never run: no last run and nothing waiting. */
export function emptyTriggerRuntimeState(): ActivityTriggerRuntimeState {
  return {
    lastRunAt: 0,
    lastCalendarSlotMs: 0,
    pendingIngestedItems: 0,
    pendingChangedPages: [],
  }
}

/** Reads saved trigger state, replacing missing or invalid numbers with 0 and dropping repeated page paths. */
export function normalizeTriggerRuntimeState(raw: unknown): ActivityTriggerRuntimeState {
  if (!isRecord(raw)) return emptyTriggerRuntimeState()
  return {
    lastRunAt: typeof raw.lastRunAt === "number" && Number.isFinite(raw.lastRunAt) && raw.lastRunAt > 0
      ? Math.floor(raw.lastRunAt)
      : 0,
    lastCalendarSlotMs:
      typeof raw.lastCalendarSlotMs === "number" && Number.isFinite(raw.lastCalendarSlotMs) && raw.lastCalendarSlotMs > 0
        ? Math.floor(raw.lastCalendarSlotMs)
        : 0,
    pendingIngestedItems:
      typeof raw.pendingIngestedItems === "number" && Number.isFinite(raw.pendingIngestedItems) && raw.pendingIngestedItems > 0
        ? Math.floor(raw.pendingIngestedItems)
        : 0,
    pendingChangedPages: Array.isArray(raw.pendingChangedPages)
      ? Array.from(new Set(raw.pendingChangedPages.filter((x): x is string => typeof x === "string" && x.trim() !== "")))
      : [],
  }
}

const VALID_INTERVAL_UNITS: readonly IntervalUnit[] = ["seconds", "minutes", "hours", "days", "weeks"]
const VALID_RECURRENCES: readonly CalendarRecurrence[] = ["daily", "weekdays", "weekly", "monthly"]

/** Turns a time such as "9:05" into "09:05"; returns null when it is not a valid 24-hour time. */
export function normalizeClockTime(raw: string): string | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(raw.trim())
  if (!m) return null
  const hh = Number(m[1])
  const mm = Number(m[2])
  if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) {
    return null
  }
  return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`
}

/**
 * Reads saved trigger settings and keeps every value within safe limits, filling in defaults such as
 * every 15 minutes or 09:00. Also accepts the older `everyMinutes` field.
 */
export function normalizeActivityTriggerConfig(raw: unknown): ActivityTriggerConfig {
  if (!isRecord(raw)) return {}
  const out: ActivityTriggerConfig = {}

  if (typeof raw.onStartup === "boolean") {
    out.onStartup = raw.onStartup
  }

  if (isRecord(raw.interval)) {
    const unitRaw = raw.interval.unit
    const unit: IntervalUnit = VALID_INTERVAL_UNITS.includes(unitRaw as IntervalUnit)
      ? (unitRaw as IntervalUnit)
      : "minutes"
    const everyRaw = typeof raw.interval.every === "number" && Number.isFinite(raw.interval.every)
      ? Math.floor(raw.interval.every)
      : 15
    const maxForUnit = unit === "seconds" ? 86_400 : unit === "minutes" ? 10_080 : unit === "hours" ? 720 : 365
    const every = Math.max(1, Math.min(maxForUnit, everyRaw))
    const enabled = raw.interval.enabled === true
    out.interval = { enabled, every, unit }
    if (enabled && unit === "minutes") {
      out.everyMinutes = every
    }
  } else if (typeof raw.everyMinutes === "number" && Number.isFinite(raw.everyMinutes)) {
    if (raw.everyMinutes > 0) {
      const every = Math.max(1, Math.min(10_080, Math.floor(raw.everyMinutes)))
      out.interval = { enabled: true, every, unit: "minutes" }
      out.everyMinutes = every
    } else {
      out.interval = { enabled: false, every: 15, unit: "minutes" }
    }
  }

  if (isRecord(raw.calendar)) {
    const recRaw = raw.calendar.recurrence
    const recurrence: CalendarRecurrence = VALID_RECURRENCES.includes(recRaw as CalendarRecurrence)
      ? (recRaw as CalendarRecurrence)
      : "daily"
    const rawTimes = Array.isArray(raw.calendar.times)
      ? raw.calendar.times.filter((x): x is string => typeof x === "string")
      : []
    const times = Array.from(
      new Set(rawTimes.map(normalizeClockTime).filter((x): x is string => x !== null)),
    ).sort()
    const daysOfWeek = Array.isArray(raw.calendar.daysOfWeek)
      ? Array.from(
          new Set(
            raw.calendar.daysOfWeek
              .filter((d): d is number => typeof d === "number" && Number.isInteger(d) && d >= 0 && d <= 6),
          ),
        ).sort((a, b) => a - b)
      : undefined
    const dayOfMonth = typeof raw.calendar.dayOfMonth === "number" && Number.isFinite(raw.calendar.dayOfMonth)
      ? Math.max(1, Math.min(31, Math.floor(raw.calendar.dayOfMonth)))
      : undefined

    out.calendar = {
      enabled: raw.calendar.enabled === true,
      recurrence,
      ...(recurrence === "weekly" ? { daysOfWeek: daysOfWeek && daysOfWeek.length > 0 ? daysOfWeek : [1] } : {}),
      ...(recurrence === "monthly" ? { dayOfMonth: dayOfMonth ?? 1 } : {}),
      times: times.length > 0 ? times : ["09:00"],
      catchUpIfMissed: raw.calendar.catchUpIfMissed === true,
    }
  }

  if (isRecord(raw.afterIngest)) {
    const minNewItems = typeof raw.afterIngest.minNewItems === "number" && Number.isFinite(raw.afterIngest.minNewItems)
      ? Math.max(1, Math.min(10_000, Math.floor(raw.afterIngest.minNewItems)))
      : 1
    out.afterIngest = {
      enabled: raw.afterIngest.enabled === true,
      minNewItems,
    }
  }

  if (typeof raw.onSourceAccepted === "boolean") {
    out.onSourceAccepted = raw.onSourceAccepted
  }

  if (isRecord(raw.onPagesChanged)) {
    const minChangedPages =
      typeof raw.onPagesChanged.minChangedPages === "number" && Number.isFinite(raw.onPagesChanged.minChangedPages)
        ? Math.max(1, Math.min(10_000, Math.floor(raw.onPagesChanged.minChangedPages)))
        : 1
    const pathPrefixes = Array.isArray(raw.onPagesChanged.pathPrefixes)
      ? raw.onPagesChanged.pathPrefixes.map((p) => String(p).trim()).filter(Boolean)
      : undefined
    out.onPagesChanged = {
      enabled: raw.onPagesChanged.enabled === true,
      minChangedPages,
      ...(pathPrefixes && pathPrefixes.length > 0 ? { pathPrefixes } : {}),
    }
  }

  if (typeof raw.onReviewResolved === "boolean") {
    out.onReviewResolved = raw.onReviewResolved
  }

  if (Array.isArray(raw.afterActivities)) {
    out.afterActivities = Array.from(
      new Set(
        raw.afterActivities
          .filter((x): x is string => typeof x === "string")
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    )
  }

  return out
}

/** Returns the length of one timer period in milliseconds, counting at least 1 unit. */
export function intervalDurationMs(spec: IntervalTriggerSpec): number {
  const n = Math.max(1, Math.floor(spec.every))
  switch (spec.unit) {
    case "seconds":
      return n * 1_000
    case "minutes":
      return n * 60_000
    case "hours":
      return n * 3_600_000
    case "days":
      return n * 86_400_000
    case "weeks":
      return n * 7 * 86_400_000
  }
}

/** Turns a number of seconds into the largest whole unit, for example 7200 seconds into every 2 hours. */
export function secondsToIntervalSpec(seconds: number): IntervalTriggerSpec {
  const s = Math.max(1, Math.floor(seconds))
  if (s % (7 * 86_400) === 0) return { enabled: true, every: s / (7 * 86_400), unit: "weeks" }
  if (s % 86_400 === 0) return { enabled: true, every: s / 86_400, unit: "days" }
  if (s % 3_600 === 0) return { enabled: true, every: s / 3_600, unit: "hours" }
  if (s % 60 === 0) return { enabled: true, every: s / 60, unit: "minutes" }
  return { enabled: true, every: s, unit: "seconds" }
}

/**
 * Computes whether a persistent interval schedule is already due (for example after an app restart)
 * or how many milliseconds remain until the next due instant.
 */
export function computeIntervalDue(
  spec: IntervalTriggerSpec,
  state: Pick<ActivityTriggerRuntimeState, "lastRunAt">,
  nowMs: number,
): { dueNow: boolean; nextDelayMs: number } {
  const periodMs = intervalDurationMs(spec)
  if (state.lastRunAt <= 0) {
    return { dueNow: false, nextDelayMs: periodMs }
  }
  const elapsed = nowMs - state.lastRunAt
  if (elapsed >= periodMs) {
    return { dueNow: true, nextDelayMs: 0 }
  }
  return { dueNow: false, nextDelayMs: Math.max(50, periodMs - elapsed) }
}

/** Tells whether a clock schedule runs on this date; a monthly day past the month's end means its last day. */
function matchesCalendarDay(spec: CalendarTriggerSpec, year: number, monthIndex: number, day: number): boolean {
  const date = new Date(year, monthIndex, day, 12, 0, 0, 0)
  const dow = date.getDay()
  switch (spec.recurrence) {
    case "daily":
      return true
    case "weekdays":
      return dow >= 1 && dow <= 5
    case "weekly": {
      const allowed = spec.daysOfWeek && spec.daysOfWeek.length > 0 ? spec.daysOfWeek : [1]
      return allowed.includes(dow)
    }
    case "monthly": {
      const daysInMonth = new Date(year, monthIndex + 1, 0).getDate()
      const target = Math.min(Math.max(1, spec.dayOfMonth ?? 1), daysInMonth)
      return day === target
    }
  }
}

/** Reads the valid clock times as hours and minutes, earliest first; with none valid it uses 09:00. */
function parseSortedClockMinutes(times: readonly string[]): Array<{ hh: number; mm: number }> {
  const parsed: Array<{ hh: number; mm: number }> = []
  for (const raw of times) {
    const norm = normalizeClockTime(raw)
    if (!norm) continue
    const [hh, mm] = norm.split(":").map(Number)
    parsed.push({ hh, mm })
  }
  if (parsed.length === 0) parsed.push({ hh: 9, mm: 0 })
  return parsed.sort((a, b) => a.hh - b.hh || a.mm - b.mm)
}

/** Returns the most recent scheduled time up to now, looking back at most 35 days, or null when there is none. */
export function latestCalendarSlotAtOrBefore(spec: CalendarTriggerSpec, nowMs: number): number | null {
  const clockSlots = parseSortedClockMinutes(spec.times)
  const base = new Date(nowMs)

  for (let dayOffset = 0; dayOffset <= 35; dayOffset += 1) {
    const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() - dayOffset, 12, 0, 0, 0)
    const y = d.getFullYear()
    const m = d.getMonth()
    const day = d.getDate()
    if (!matchesCalendarDay(spec, y, m, day)) continue

    for (let i = clockSlots.length - 1; i >= 0; i -= 1) {
      const slot = new Date(y, m, day, clockSlots[i].hh, clockSlots[i].mm, 0, 0).getTime()
      if (slot <= nowMs) return slot
    }
  }
  return null
}

/** Returns the next scheduled time after now, looking ahead at most 370 days, or null when there is none. */
export function nextCalendarSlotAfter(spec: CalendarTriggerSpec, nowMs: number): number | null {
  const clockSlots = parseSortedClockMinutes(spec.times)
  const base = new Date(nowMs)

  for (let dayOffset = 0; dayOffset <= 370; dayOffset += 1) {
    const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + dayOffset, 12, 0, 0, 0)
    const y = d.getFullYear()
    const m = d.getMonth()
    const day = d.getDate()
    if (!matchesCalendarDay(spec, y, m, day)) continue

    for (const { hh, mm } of clockSlots) {
      const slot = new Date(y, m, day, hh, mm, 0, 0).getTime()
      if (slot > nowMs) return slot
    }
  }
  return null
}

/**
 * Decides whether a clock schedule should run now: a slot that just passed (within 5 seconds) runs, and an older
 * missed slot runs only with catch-up turned on. Also returns how long to wait for the next slot.
 */
export function computeCalendarDue(
  spec: CalendarTriggerSpec,
  state: Pick<ActivityTriggerRuntimeState, "lastRunAt" | "lastCalendarSlotMs">,
  nowMs: number,
): {
  dueNow: boolean
  slotMs: number | null
  trigger: "calendar:scheduled" | "calendar:catch-up" | null
  nextDelayMs: number | null
} {
  const latest = latestCalendarSlotAtOrBefore(spec, nowMs)
  const next = nextCalendarSlotAfter(spec, nowMs)
  const nextDelayMs = next !== null ? Math.max(100, next - nowMs) : null

  if (latest !== null && state.lastCalendarSlotMs < latest && state.lastRunAt < latest) {
    const withinImmediateWindow = nowMs - latest < 5_000
    if (withinImmediateWindow) {
      return {
        dueNow: true,
        slotMs: latest,
        trigger: "calendar:scheduled",
        nextDelayMs,
      }
    }
    if (spec.catchUpIfMissed) {
      return {
        dueNow: true,
        slotMs: latest,
        trigger: "calendar:catch-up",
        nextDelayMs,
      }
    }
  }

  return {
    dueNow: false,
    slotMs: null,
    trigger: null,
    nextDelayMs,
  }
}

/** Works out a plugin's default trigger settings from the event subscriptions in its manifest that are on by default. */
export function extractTriggerFromSubscriptions(subs: readonly PluginSubscriptionSpec[]): ActivityTriggerConfig {
  const out: ActivityTriggerConfig = { afterActivities: [] }
  const afterSet = new Set<string>()

  for (const s of subs) {
    if (!s.enabledByDefault) continue
    if (s.events.includes("app.startup")) {
      out.onStartup = true
    }
    if (s.events.includes("timer.fired") && s.everySeconds && s.everySeconds > 0) {
      const interval = secondsToIntervalSpec(s.everySeconds)
      out.interval = interval
      if (interval.unit === "minutes") out.everyMinutes = interval.every
    }
    if (s.events.includes("ingest.completed")) {
      out.afterIngest = {
        enabled: true,
        minNewItems: Math.max(1, s.minCumulativeCount ?? 1),
      }
    }
    if (s.events.includes("source.accepted")) {
      out.onSourceAccepted = true
    }
    if (s.events.includes("pages.changed")) {
      out.onPagesChanged = {
        enabled: true,
        minChangedPages: Math.max(1, s.minCumulativeCount ?? 1),
        ...(s.pathPrefixes.length > 0 ? { pathPrefixes: [...s.pathPrefixes] } : {}),
      }
    }
    if (s.events.includes("review.resolved")) {
      out.onReviewResolved = true
    }
    if (s.events.includes("activity.completed")) {
      for (const a of s.afterActivities ?? []) {
        if (a && a !== "*") afterSet.add(a)
      }
    }
  }

  out.afterActivities = Array.from(afterSet)
  return out
}

/** Combines default trigger settings with the user's changes: each trigger the user set replaces the default one. */
export function mergeEffectiveTrigger(
  baseConfig: ActivityTriggerConfig,
  override: ActivityTriggerConfig | undefined,
): ActivityTriggerConfig {
  if (!override) return normalizeActivityTriggerConfig(baseConfig)
  const normBase = normalizeActivityTriggerConfig(baseConfig)
  const normOver = normalizeActivityTriggerConfig(override)

  const merged: ActivityTriggerConfig = {
    onStartup: normOver.onStartup ?? normBase.onStartup,
    interval: normOver.interval ?? normBase.interval,
    calendar: normOver.calendar ?? normBase.calendar,
    afterIngest: normOver.afterIngest ?? normBase.afterIngest,
    onSourceAccepted: normOver.onSourceAccepted ?? normBase.onSourceAccepted,
    onPagesChanged: normOver.onPagesChanged ?? normBase.onPagesChanged,
    onReviewResolved: normOver.onReviewResolved ?? normBase.onReviewResolved,
    afterActivities: normOver.afterActivities ?? normBase.afterActivities ?? [],
  }
  if (merged.interval?.enabled && merged.interval.unit === "minutes") {
    merged.everyMinutes = merged.interval.every
  }
  return merged
}

/**
 * Turns trigger settings into the event subscriptions the automation engine runs, one per active trigger.
 * Keeps the ignored authors and the decision-step choice of the manifest's own subscriptions.
 */
export function buildSubscriptionsFromTrigger(
  effective: ActivityTriggerConfig,
  baseSubs: readonly PluginSubscriptionSpec[],
  debounceMs: number,
): PluginSubscriptionSpec[] {
  const useDecision = baseSubs.some((s) => s.useDecisionStep)
  const ignoreAuthors = Array.from(new Set(baseSubs.flatMap((s) => s.ignoreAuthors)))
  const subs: PluginSubscriptionSpec[] = []

  const addEventSub = (
    id: string,
    eventType: WikiDomainEventType,
    extra?: Partial<PluginSubscriptionSpec>,
  ) => {
    subs.push({
      id,
      events: [eventType],
      command: "run",
      pathPrefixes: [],
      ignoreAuthors,
      debounceMs,
      minIntervalMs: 0,
      useDecisionStep: useDecision,
      enabledByDefault: true,
      ...extra,
    })
  }

  if (effective.onStartup) {
    addEventSub("trigger-on-startup", "app.startup", { debounceMs: 50 })
  }
  if (effective.afterIngest?.enabled) {
    addEventSub("trigger-after-ingest", "ingest.completed", {
      minCumulativeCount: Math.max(1, effective.afterIngest.minNewItems),
    })
  }
  if (effective.onSourceAccepted) {
    addEventSub("trigger-source-accepted", "source.accepted")
  }
  if (effective.onPagesChanged?.enabled) {
    addEventSub("trigger-pages-changed", "pages.changed", {
      minCumulativeCount: Math.max(1, effective.onPagesChanged.minChangedPages),
      pathPrefixes: effective.onPagesChanged.pathPrefixes ?? [],
    })
  }
  if (effective.onReviewResolved) {
    addEventSub("trigger-review-resolved", "review.resolved")
  }
  if (effective.afterActivities && effective.afterActivities.length > 0) {
    addEventSub("trigger-after-activities", "activity.completed", {
      afterActivities: [...effective.afterActivities],
    })
  }
  if (effective.interval?.enabled) {
    const everySeconds = Math.max(1, Math.round(intervalDurationMs(effective.interval) / 1_000))
    addEventSub("trigger-interval", "timer.fired", {
      debounceMs: 0,
      everySeconds,
    })
  }
  if (effective.calendar?.enabled) {
    addEventSub("trigger-calendar", "calendar.fired", {
      debounceMs: 0,
    })
  }

  return subs
}

const WEEKDAY_SHORT_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const

/** Describes each active trigger in a short English phrase for the screen, such as "Every 2 hours". */
export function describeTriggerParts(
  config: ActivityTriggerConfig | undefined,
  resolveActivityName?: (id: string) => string,
): string[] {
  if (!config) return []
  const parts: string[] = []

  if (config.onStartup) {
    parts.push("At startup")
  }

  const interval = config.interval ?? (config.everyMinutes && config.everyMinutes > 0
    ? { enabled: true, every: config.everyMinutes, unit: "minutes" as const }
    : undefined)
  if (interval?.enabled && interval.every > 0) {
    const unitLabel = interval.every === 1 ? interval.unit.replace(/s$/, "") : interval.unit
    parts.push(`Every ${interval.every} ${unitLabel}`)
  }

  if (config.calendar?.enabled) {
    const times = config.calendar.times.join(", ")
    let recLabel = "Daily"
    if (config.calendar.recurrence === "weekdays") {
      recLabel = "Weekdays"
    } else if (config.calendar.recurrence === "weekly") {
      const days = (config.calendar.daysOfWeek ?? [1])
        .map((d) => WEEKDAY_SHORT_NAMES[d] ?? "")
        .filter(Boolean)
        .join(", ")
      recLabel = `Weekly (${days})`
    } else if (config.calendar.recurrence === "monthly") {
      recLabel = `Monthly (day ${config.calendar.dayOfMonth ?? 1})`
    }
    const catchUp = config.calendar.catchUpIfMissed ? ", catch up if missed" : ""
    parts.push(`${recLabel} at ${times}${catchUp}`)
  }

  if (config.afterIngest?.enabled) {
    const n = config.afterIngest.minNewItems
    parts.push(n > 1 ? `After ingest (${n}+ new sources)` : "After ingest")
  }

  if (config.onSourceAccepted) {
    parts.push("When sources are imported")
  }

  if (config.onPagesChanged?.enabled) {
    const n = config.onPagesChanged.minChangedPages
    parts.push(n > 1 ? `After ${n}+ wiki page edits` : "When wiki pages change")
  }

  if (config.onReviewResolved) {
    parts.push("After review decisions")
  }

  if (config.afterActivities && config.afterActivities.length > 0) {
    const names = config.afterActivities.map((id) => (resolveActivityName ? resolveActivityName(id) : id))
    parts.push(`After ${names.join(", ")}`)
  }

  return parts
}

/** Tells whether at least one trigger is turned on, so the Activity can start without a click. */
export function hasActiveTrigger(config: ActivityTriggerConfig | undefined): boolean {
  if (!config) return false
  if (config.onStartup) return true
  const interval = config.interval ?? (config.everyMinutes && config.everyMinutes > 0
    ? { enabled: true, every: config.everyMinutes, unit: "minutes" as const }
    : undefined)
  if (interval?.enabled && interval.every > 0) return true
  if (config.calendar?.enabled) return true
  if (config.afterIngest?.enabled) return true
  if (config.onSourceAccepted) return true
  if (config.onPagesChanged?.enabled) return true
  if (config.onReviewResolved) return true
  if (config.afterActivities && config.afterActivities.length > 0) return true
  return false
}

export type NeverTriggeredReason =
  | "disabled-globally"
  | "disabled-project"
  | "manual-only"
  | "no-trigger"

export interface ActivityTriggerAuditInput {
  id: string
  name: string
  kind: "builtin" | "plugin"
  /** Built-in activities that only ever run when clicked manually (for example lint, duplicate-scan). */
  manualOnly?: boolean
  /** Built-in activities with their own built-in watcher/timer outside AutomationEngine (for example ingest, scheduled-import). */
  hasBuiltInAutoTrigger?: boolean
  enabledGlobally: boolean
  enabledForProject: boolean
  trigger?: ActivityTriggerConfig
}

export interface NeverTriggeredActivity {
  id: string
  name: string
  kind: "builtin" | "plugin"
  reason: NeverTriggeredReason
}

/** Lists the Activities that will never start on their own in this project, each with the reason why. */
export function findNeverTriggeredActivities(
  items: readonly ActivityTriggerAuditInput[],
): NeverTriggeredActivity[] {
  const out: NeverTriggeredActivity[] = []
  for (const item of items) {
    if (!item.enabledGlobally) {
      out.push({ id: item.id, name: item.name, kind: item.kind, reason: "disabled-globally" })
      continue
    }
    if (!item.enabledForProject) {
      out.push({ id: item.id, name: item.name, kind: item.kind, reason: "disabled-project" })
      continue
    }
    if (item.manualOnly) {
      out.push({ id: item.id, name: item.name, kind: item.kind, reason: "manual-only" })
      continue
    }
    if (item.hasBuiltInAutoTrigger !== undefined) {
      if (!item.hasBuiltInAutoTrigger) {
        out.push({ id: item.id, name: item.name, kind: item.kind, reason: "no-trigger" })
      }
      continue
    }
    if (!hasActiveTrigger(item.trigger)) {
      out.push({ id: item.id, name: item.name, kind: item.kind, reason: "no-trigger" })
    }
  }
  return out
}
