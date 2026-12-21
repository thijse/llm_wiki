import assert from "node:assert/strict"
import { test } from "node:test"
import type { ApiIngestSummary } from "../src/api-client.js"
import {
  INGEST_CONTROL_TOOLS,
  formatIngestControl,
  formatIngestStatus,
} from "../src/ingest-format.js"

const SUMMARY: ApiIngestSummary = {
  pending: 2,
  processing: 1,
  failed: 1,
  cancelled: 0,
  completed: 4,
  total: 8,
  paused: false,
  blockedOnLlmConfig: false,
  persistenceError: null,
}

test("every ingest control tool maps to a distinct API action", () => {
  const actions = Object.values(INGEST_CONTROL_TOOLS).map((tool) => tool.action)
  assert.deepEqual([...actions].sort(), ["pause", "resume", "retry-failed"])
  for (const name of Object.keys(INGEST_CONTROL_TOOLS)) assert.match(name, /^llm_wiki_ingest_/)
})

test("formatIngestStatus lists tasks, errors, retries and the omitted count", () => {
  const text = formatIngestStatus({
    summary: SUMMARY,
    tasks: [
      { id: "a", sourcePath: "raw/sources/a.md", folderContext: "", status: "processing", error: null, retryCount: 0, addedAt: 0 },
      { id: "b", sourcePath: "raw/sources/b.md", folderContext: "", status: "failed", error: "timeout", retryCount: 2, addedAt: 0 },
    ],
    omittedTasks: 5,
  })

  assert.match(text, /- Paused: no/)
  assert.match(text, /- Pending: 2/)
  assert.match(text, /1\. \[processing\] raw\/sources\/a\.md/)
  assert.match(text, /2\. \[failed\] raw\/sources\/b\.md\n {3}Error: timeout\n {3}Retries: 2/)
  assert.match(text, /\.\.\. and 5 more$/)
  assert.doesNotMatch(text, /Blocked|Queue save error/)
})

test("formatIngestStatus reports why the queue cannot run", () => {
  const text = formatIngestStatus({
    summary: { ...SUMMARY, paused: true, blockedOnLlmConfig: true, persistenceError: "disk full" },
    tasks: [],
    omittedTasks: 0,
  })

  assert.match(text, /- Paused: yes/)
  assert.match(text, /- Blocked: no usable ingest model is configured/)
  assert.match(text, /- Queue save error: disk full/)
  assert.doesNotMatch(text, /Unfinished tasks|more$/)
})

test("formatIngestControl shows the action outcome and the summary", () => {
  const resume = formatIngestControl({
    action: "resume",
    projectId: "p1",
    result: { resumed: false },
    summary: { ...SUMMARY, paused: true },
  })
  assert.match(resume, /^# Ingest resume/)
  assert.match(resume, /Resumed: no/)
  assert.match(resume, /- Paused: yes/)

  const retry = formatIngestControl({
    action: "retry-failed",
    projectId: "p1",
    result: { requeued: 3 },
    summary: SUMMARY,
  })
  assert.match(retry, /Requeued: 3 task\(s\)/)
  assert.doesNotMatch(retry, /Resumed/)
})
