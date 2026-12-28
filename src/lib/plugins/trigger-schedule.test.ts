import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { PluginRegistry } from "@/worker/plugin-registry"
import { AutomationEngine } from "./automation"
import { mergeConfigWithPresets } from "./manifest"
import {
  buildSubscriptionsFromTrigger,
  computeCalendarDue,
  computeIntervalDue,
  describeTriggerParts,
  emptyTriggerRuntimeState,
  findNeverTriggeredActivities,
  hasActiveTrigger,
  intervalDurationMs,
  latestCalendarSlotAtOrBefore,
  nextCalendarSlotAfter,
  normalizeActivityTriggerConfig,
  type CalendarTriggerSpec,
} from "./trigger-schedule"

describe("Expanded, combinable, and persistent Activity triggers", () => {
  let tempDir = ""

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "llmwiki-trig-"))
  })

  afterEach(async () => {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
    }
  })

  it("computes interval durations across seconds, minutes, hours, days, and weeks and preserves countdown across reboot", async () => {
    expect(intervalDurationMs({ enabled: true, every: 30, unit: "seconds" })).toBe(30_000)
    expect(intervalDurationMs({ enabled: true, every: 15, unit: "minutes" })).toBe(900_000)
    expect(intervalDurationMs({ enabled: true, every: 6, unit: "hours" })).toBe(21_600_000)
    expect(intervalDurationMs({ enabled: true, every: 2, unit: "days" })).toBe(172_800_000)
    expect(intervalDurationMs({ enabled: true, every: 1, unit: "weeks" })).toBe(604_800_000)

    const spec = { enabled: true, every: 1, unit: "days" as const }
    const ranYesterday = Date.parse("2026-11-20T14:00:00Z")

    // Rebooted at 10:00 next day -> 4 hours remaining, NOT reset to 24 hours.
    const dueMorning = computeIntervalDue(spec, { lastRunAt: ranYesterday }, Date.parse("2026-11-21T10:00:00Z"))
    expect(dueMorning.dueNow).toBe(false)
    expect(dueMorning.nextDelayMs).toBe(4 * 3_600_000)

    // Rebooted at 15:00 next day -> overdue by 1 hour, runs immediately!
    const dueAfternoon = computeIntervalDue(spec, { lastRunAt: ranYesterday }, Date.parse("2026-11-21T15:00:00Z"))
    expect(dueAfternoon.dueNow).toBe(true)

    // End-to-end persistence across two PluginRegistry + AutomationEngine instances ("reboot").
    let clockMs = ranYesterday
    const reg1 = new PluginRegistry(tempDir)
    await reg1.ensureLoaded()
    const engine1 = new AutomationEngine({
      stateStore: reg1.createAutomationStateStore(),
      now: () => clockMs,
    })
    engine1.recordExternalRun("plugin:git-repo-importer", "C:/Wiki/Alpha", ranYesterday)
    engine1.dispose()
    await reg1.flushAutomationRuntimeStates()

    // Simulate app restart 25 hours later -> overdue 1-day interval runs immediately on project open!
    clockMs = ranYesterday + 25 * 3_600_000
    const reg2 = new PluginRegistry(tempDir)
    await reg2.ensureLoaded()
    const fired: string[] = []
    const subs = buildSubscriptionsFromTrigger({ interval: spec }, [], 10)
    const engine2 = new AutomationEngine({
      stateStore: reg2.createAutomationStateStore(),
      now: () => clockMs,
    })
    engine2.registerSubscriber({
      targetId: "plugin:git-repo-importer",
      authorId: "plugin:git-repo-importer",
      enabled: true,
      subscriptions: subs,
      interval: spec,
      execute: async ({ trigger }) => {
        fired.push(trigger)
        return { pagesChanged: 0 }
      },
    })
    engine2.trackProject("C:/Wiki/Alpha")
    await new Promise((r) => setTimeout(r, 40))
    expect(fired).toEqual(["interval:1-days"])
    engine2.dispose()
    await reg2.flushAutomationRuntimeStates()
  })

  it("evaluates calendar recurrences (daily, weekdays, weekly, monthly) and catchUpIfMissed across reboot without double-firing", async () => {
    // Wednesday 2026-11-25 10:30 local time
    const wed1030 = new Date(2026, 10, 25, 10, 30, 0, 0).getTime()
    const wed0900 = new Date(2026, 10, 25, 9, 0, 0, 0).getTime()
    const wed1730 = new Date(2026, 10, 25, 17, 30, 0, 0).getTime()

    const calCatchUp: CalendarTriggerSpec = {
      enabled: true,
      recurrence: "weekdays",
      times: ["09:00", "17:30"],
      catchUpIfMissed: true,
    }
    expect(latestCalendarSlotAtOrBefore(calCatchUp, wed1030)).toBe(wed0900)
    expect(nextCalendarSlotAfter(calCatchUp, wed1030)).toBe(wed1730)

    // Missed 09:00 with catchUpIfMissed=true -> dueNow!
    const dueCatchUp = computeCalendarDue(calCatchUp, emptyTriggerRuntimeState(), wed1030)
    expect(dueCatchUp.dueNow).toBe(true)
    expect(dueCatchUp.trigger).toBe("calendar:catch-up")
    expect(dueCatchUp.slotMs).toBe(wed0900)

    // Same missed 09:00 with catchUpIfMissed=false -> waits for 17:30!
    const calSkip: CalendarTriggerSpec = { ...calCatchUp, catchUpIfMissed: false }
    const dueSkip = computeCalendarDue(calSkip, emptyTriggerRuntimeState(), wed1030)
    expect(dueSkip.dueNow).toBe(false)
    expect(dueSkip.nextDelayMs).toBe(wed1730 - wed1030)

    // Monthly day 31 clamps cleanly to Feb 28 in a non-leap year (2026).
    const monthly31: CalendarTriggerSpec = {
      enabled: true,
      recurrence: "monthly",
      dayOfMonth: 31,
      times: ["08:15"],
      catchUpIfMissed: true,
    }
    const feb1 = new Date(2026, 1, 1, 12, 0, 0, 0).getTime()
    const feb28Slot = new Date(2026, 1, 28, 8, 15, 0, 0).getTime()
    expect(nextCalendarSlotAfter(monthly31, feb1)).toBe(feb28Slot)

    // Verify catch-up runs ONCE on first reboot and does NOT double-fire on a second reboot 10 minutes later!
    let nowMs = wed1030
    const regA = new PluginRegistry(tempDir)
    await regA.ensureLoaded()
    const runsA: string[] = []
    const subs = buildSubscriptionsFromTrigger({ calendar: calCatchUp }, [], 10)
    const engA = new AutomationEngine({ stateStore: regA.createAutomationStateStore(), now: () => nowMs })
    engA.registerSubscriber({
      targetId: "plugin:outlook-mail",
      authorId: "plugin:outlook-mail",
      enabled: true,
      subscriptions: subs,
      calendar: calCatchUp,
      execute: async ({ trigger }) => {
        runsA.push(trigger)
        return { pagesChanged: 0 }
      },
    })
    engA.trackProject("C:/Wiki/Beta")
    await new Promise((r) => setTimeout(r, 40))
    expect(runsA).toEqual(["calendar:catch-up"])
    engA.dispose()
    await regA.flushAutomationRuntimeStates()

    // Second reboot at 10:40 same morning -> 09:00 slot was already fulfilled, so 0 duplicate runs!
    nowMs = wed1030 + 10 * 60_000
    const regB = new PluginRegistry(tempDir)
    await regB.ensureLoaded()
    const runsB: string[] = []
    const engB = new AutomationEngine({ stateStore: regB.createAutomationStateStore(), now: () => nowMs })
    engB.registerSubscriber({
      targetId: "plugin:outlook-mail",
      authorId: "plugin:outlook-mail",
      enabled: true,
      subscriptions: subs,
      calendar: calCatchUp,
      execute: async ({ trigger }) => {
        runsB.push(trigger)
        return { pagesChanged: 0 }
      },
    })
    engB.trackProject("C:/Wiki/Beta")
    await new Promise((r) => setTimeout(r, 40))
    expect(runsB).toEqual([])
    engB.dispose()
    await regB.flushAutomationRuntimeStates()
  })

  it("accumulates cumulative afterIngest counts across batches and reboots, and combines with startup and other events", async () => {
    const triggerCfg = normalizeActivityTriggerConfig({
      onStartup: true,
      afterIngest: { enabled: true, minNewItems: 10 },
      onReviewResolved: true,
    })
    expect(describeTriggerParts(triggerCfg)).toEqual([
      "At startup",
      "After ingest (10+ new sources)",
      "After review decisions",
    ])

    const subs = buildSubscriptionsFromTrigger(triggerCfg, [], 10)

    // Session 1: 5 sources ingested -> counter reaches 5 (< 10), does NOT run yet, persisted to disk!
    const reg1 = new PluginRegistry(tempDir)
    await reg1.ensureLoaded()
    const runs1: string[] = []
    const eng1 = new AutomationEngine({ stateStore: reg1.createAutomationStateStore() })
    eng1.registerSubscriber({
      targetId: "plugin:semantic-linker",
      authorId: "plugin:semantic-linker",
      enabled: true,
      subscriptions: subs,
      execute: async ({ trigger }) => {
        runs1.push(trigger)
        return { pagesChanged: 0 }
      },
    })

    eng1.emit({ type: "ingest.completed", projectPath: "C:/Wiki/Gamma", count: 5, author: "ingest" })
    await new Promise((r) => setTimeout(r, 40))
    expect(runs1).toEqual([])
    expect(eng1.getRuntimeState("plugin:semantic-linker", "C:/Wiki/Gamma").pendingIngestedItems).toBe(5)
    eng1.dispose()
    await reg1.flushAutomationRuntimeStates()

    // Session 2 (after reboot): 5 more sources ingested -> 5 + 5 = 10 >= 10 -> triggers AND resets counter to 0!
    const reg2 = new PluginRegistry(tempDir)
    await reg2.ensureLoaded()
    const runs2: string[] = []
    const eng2 = new AutomationEngine({ stateStore: reg2.createAutomationStateStore() })
    eng2.registerSubscriber({
      targetId: "plugin:semantic-linker",
      authorId: "plugin:semantic-linker",
      enabled: true,
      subscriptions: subs,
      execute: async ({ trigger }) => {
        runs2.push(trigger)
        return { pagesChanged: 0 }
      },
    })
    expect(eng2.getRuntimeState("plugin:semantic-linker", "C:/Wiki/Gamma").pendingIngestedItems).toBe(5)

    eng2.emit({ type: "ingest.completed", projectPath: "C:/Wiki/Gamma", count: 5, author: "ingest" })
    await new Promise((r) => setTimeout(r, 40))
    expect(runs2).toEqual(["ingest:10-items"])
    expect(eng2.getRuntimeState("plugin:semantic-linker", "C:/Wiki/Gamma").pendingIngestedItems).toBe(0)

    // Combined triggers on the same subscriber: app.startup and review.resolved also fire cleanly!
    eng2.emit({ type: "app.startup", projectPath: "C:/Wiki/Gamma", triggerLabel: "startup" })
    await new Promise((r) => setTimeout(r, 80))
    eng2.emit({ type: "review.resolved", projectPath: "C:/Wiki/Gamma" })
    await new Promise((r) => setTimeout(r, 40))
    expect(runs2).toEqual(["ingest:10-items", "startup", "event:review.resolved"])

    eng2.dispose()
    await reg2.flushAutomationRuntimeStates()
  })

  it("injects reusable connector settings presets and UI groups without plugin boilerplate", () => {
    const merged = mergeConfigWithPresets(
      ["connector-common", "cursor-window", "full-sync-safety", "ai-triage"],
      {
        type: "object",
        properties: {
          folders: { type: "string", title: "Folders", default: "Inbox" },
        },
        required: ["folders"],
      },
      null,
    )
    expect(merged.configSchema?.properties.folders?.default).toBe("Inbox")
    expect(merged.configSchema?.properties.dataClass?.enum).toEqual(["public", "internal", "restricted"])
    expect(merged.configSchema?.properties.lookbackDays?.default).toBe(30)
    expect(merged.configSchema?.properties.confirmLargeDelete?.default).toBe(false)
    expect(merged.configSchema?.properties.useAiTriage?.default).toBe(false)
    expect(merged.configSchema?.properties.modelRole?.format).toBe("model-role")
    expect(merged.uiSchema?.groups.map((g) => g.title)).toEqual([
      "Connector options",
      "Sync window",
      "AI filtering",
      "Privacy and safety",
    ])
  })

  it("identifies activities that will never trigger automatically and explains why", () => {
    expect(hasActiveTrigger(undefined)).toBe(false)
    expect(hasActiveTrigger({ interval: { enabled: true, every: 15, unit: "minutes" } })).toBe(true)

    const findings = findNeverTriggeredActivities(
      [
        {
          id: "lint",
          name: "Wiki Lint",
          kind: "builtin",
          manualOnly: true,
          enabledGlobally: true,
          enabledForProject: true,
        },
        {
          id: "plugin:tag-index",
          name: "Tag Index Builder",
          kind: "plugin",
          enabledGlobally: true,
          enabledForProject: false,
          trigger: { onPagesChanged: { enabled: true, minChangedPages: 1 } },
        },
        {
          id: "plugin:git-repo-importer",
          name: "Git Repositories Connector",
          kind: "plugin",
          enabledGlobally: false,
          enabledForProject: false,
          trigger: { interval: { enabled: true, every: 60, unit: "minutes" } },
        },
        {
          id: "people-name-resolver",
          name: "People Name Resolver",
          kind: "builtin",
          enabledGlobally: true,
          enabledForProject: true,
          trigger: undefined,
        },
        {
          id: "list-builder",
          name: "List Builder",
          kind: "builtin",
          enabledGlobally: true,
          enabledForProject: true,
          trigger: { afterIngest: { enabled: true, minNewItems: 1 } },
        },
      ],
      true,
    )

    expect(findings).toEqual([
      { id: "lint", name: "Wiki Lint", kind: "builtin", reason: "manual-only" },
      { id: "plugin:tag-index", name: "Tag Index Builder", kind: "plugin", reason: "disabled-project" },
      { id: "plugin:git-repo-importer", name: "Git Repositories Connector", kind: "plugin", reason: "disabled-globally" },
      { id: "people-name-resolver", name: "People Name Resolver", kind: "builtin", reason: "no-trigger" },
    ])

    const workerOffFindings = findNeverTriggeredActivities(
      [
        {
          id: "list-builder",
          name: "List Builder",
          kind: "builtin",
          enabledGlobally: true,
          enabledForProject: true,
          trigger: { afterIngest: { enabled: true, minNewItems: 1 } },
        },
      ],
      false,
    )
    expect(workerOffFindings).toEqual([
      { id: "list-builder", name: "List Builder", kind: "builtin", reason: "worker-off" },
    ])
  })
})
