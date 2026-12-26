import { describe, it, expect, vi, beforeEach } from "vitest"

const { mockStreamChat, mockGetTaskLlmConfig } = vi.hoisted(() => ({
  mockStreamChat: vi.fn(),
  mockGetTaskLlmConfig: vi.fn(),
}))
vi.mock("@/lib/llm-client", () => ({ streamChat: mockStreamChat }))
vi.mock("@/lib/llm-task-routing", () => ({ getTaskLlmConfig: mockGetTaskLlmConfig }))

import {
  buildScoringPrompt,
  itemsInTier,
  parseScoresResponse,
  scorePendingReviews,
  selectedVisibleIds,
  SCORE_BATCH_SIZE,
  tierForItem,
} from "@/lib/review-scorer"
import { useReviewStore, type ReviewItem } from "@/stores/review-store"
import { useActivityStore } from "@/stores/activity-store"
import { useWikiStore } from "@/stores/wiki-store"

const PROJECT = "C:/Wiki/P"

function item(partial: Partial<ReviewItem> & { id: string; title: string }): ReviewItem {
  return {
    type: "suggestion",
    description: "",
    options: [],
    resolved: false,
    createdAt: 0,
    ...partial,
  }
}

const usableConfig = {
  provider: "openai",
  apiKey: "key",
  model: "model",
  ollamaUrl: "",
  customEndpoint: "",
  maxContextSize: 8192,
}

beforeEach(() => {
  mockStreamChat.mockReset()
  mockGetTaskLlmConfig.mockReset()
  mockGetTaskLlmConfig.mockReturnValue(usableConfig)
  useReviewStore.setState({ items: [] })
  useActivityStore.setState({ items: [] })
})

describe("tierForItem", () => {
  it("maps boundaries to keep/maybe/drop", () => {
    expect(tierForItem("suggestion", 80)).toBe("keep")
    expect(tierForItem("suggestion", 100)).toBe("keep")
    expect(tierForItem("suggestion", 79)).toBe("maybe")
    expect(tierForItem("suggestion", 40)).toBe("maybe")
    expect(tierForItem("suggestion", 39)).toBe("drop")
    expect(tierForItem("suggestion", 0)).toBe("drop")
  })

  it("never puts a contradiction in drop", () => {
    expect(tierForItem("contradiction", 0)).toBe("maybe")
    expect(tierForItem("contradiction", 39)).toBe("maybe")
    expect(tierForItem("contradiction", 85)).toBe("keep")
  })
})

describe("buildScoringPrompt", () => {
  it("includes every id, type, title and truncated description", () => {
    const longDesc = "建议对照权威框架".repeat(100) // 700 chars, must be truncated
    const items = [
      item({ id: "r-1", type: "suggestion", title: "补 OWASP 对照", description: longDesc }),
      item({ id: "r-2", type: "contradiction", title: "A vs B 矛盾", description: "两处说法不一" }),
    ]
    const prompt = buildScoringPrompt(items)
    expect(prompt).toContain("id=r-1 [suggestion] 补 OWASP 对照")
    expect(prompt).toContain("id=r-2 [contradiction] A vs B 矛盾")
    expect(prompt).toContain("- 80-100:")
    expect(prompt).not.toContain('"tier"')
    // The 700-char description is truncated to ≤160 chars: the full
    // repeated text must NOT appear verbatim in the prompt.
    expect(prompt).not.toContain(longDesc)
    expect(prompt).toContain("建议对照权威框架".repeat(10)) // leading chars survive
  })
})

describe("parseScoresResponse", () => {
  const batch = [
    item({ id: "r-1", title: "one" }),
    item({ id: "r-2", title: "two" }),
    item({ id: "r-3", title: "three" }),
    item({ id: "r-4", title: "four", type: "contradiction" }),
  ]

  it("parses valid scores and drops out-of-batch / invalid entries", () => {
    const raw = JSON.stringify({
      scores: [
        { id: "r-1", score: 92, reason: "real gap" },
        { id: "r-2", score: "high", reason: "not a number" },
        { id: "r-unknown", score: 50, reason: "not in batch" },
        { id: "r-3", score: 999, reason: "clamped" },
      ],
    })
    const out = parseScoresResponse(raw, batch)
    expect(out.map((s) => s.id)).toEqual(["r-1", "r-3"])
    expect(out[0]).toMatchObject({ score: 92, tier: "keep", reason: "real gap" })
    expect(out[1].score).toBe(100)
  })

  it("derives the tier from the score, ignoring a contradicting model tier", () => {
    const raw = JSON.stringify({ scores: [{ id: "r-1", score: 10, tier: "keep" }] })
    expect(parseScoresResponse(raw, batch)[0].tier).toBe("drop")
  })

  it("keeps a low-scored contradiction out of drop", () => {
    const raw = JSON.stringify({ scores: [{ id: "r-4", score: 5, reason: "vague" }] })
    expect(parseScoresResponse(raw, batch)[0].tier).toBe("maybe")
  })

  it("uses the first score when the model repeats an id", () => {
    const raw = JSON.stringify({
      scores: [
        { id: "r-1", score: 90, reason: "first" },
        { id: "r-1", score: 5, reason: "second" },
      ],
    })
    const out = parseScoresResponse(raw, batch)
    expect(out).toHaveLength(1)
    expect(out[0].reason).toBe("first")
  })

  it("tolerates markdown fences and caps long reasons", () => {
    const raw = "```json\n" + JSON.stringify({ scores: [{ id: "r-1", score: 55, reason: "x".repeat(500) }] }) + "\n```"
    const out = parseScoresResponse(raw, batch)
    expect(out).toHaveLength(1)
    expect(out[0].tier).toBe("maybe")
    expect(out[0].reason).toHaveLength(120)
  })

  it("returns [] on garbage / missing scores array", () => {
    expect(parseScoresResponse("not json at all", batch)).toEqual([])
    expect(parseScoresResponse(JSON.stringify({ nope: true }), batch)).toEqual([])
    expect(parseScoresResponse("", batch)).toEqual([])
  })
})

describe("tier filter and selection", () => {
  const keep = item({ id: "k", title: "k", aiTier: "keep" })
  const drop = item({ id: "d", title: "d", aiTier: "drop" })
  const unscored = item({ id: "u", title: "u" })

  it("filters by tier and keeps unscored items under all", () => {
    expect(itemsInTier([keep, drop, unscored], "all")).toHaveLength(3)
    expect(itemsInTier([keep, drop, unscored], "drop")).toEqual([drop])
  })

  it("never returns a selected item that is hidden by the filter", () => {
    const visible = itemsInTier([keep, drop, unscored], "drop")
    expect(selectedVisibleIds(visible, new Set(["k", "d", "u"]))).toEqual(["d"])
  })
})

describe("scorePendingReviews", () => {
  beforeEach(() => {
    useWikiStore.setState({ project: { id: "p", name: "P", path: PROJECT } })
  })

  function pendingItems(count: number, type: ReviewItem["type"] = "suggestion"): ReviewItem[] {
    return Array.from({ length: count }, (_, i) => item({ id: `r-${i}`, title: `t${i}`, type }))
  }

  function answerWithScore(score: number) {
    mockStreamChat.mockImplementation(async (_cfg, messages, cb) => {
      const ids = [...(messages[0].content as string).matchAll(/id=(\S+)/g)].map((m) => m[1])
      cb.onToken(JSON.stringify({ scores: ids.map((id) => ({ id, score, reason: "r" })) }))
      cb.onDone()
    })
  }

  it("scores in batches and writes results to the store", async () => {
    const pending = pendingItems(SCORE_BATCH_SIZE + 10)
    useReviewStore.setState({ items: pending })
    answerWithScore(85)

    const scored = await scorePendingReviews(PROJECT, pending)

    expect(scored).toBe(SCORE_BATCH_SIZE + 10)
    expect(mockStreamChat).toHaveBeenCalledTimes(2)
    expect(useReviewStore.getState().items.every((i) => i.aiTier === "keep")).toBe(true)
  })

  it("asks for a compact buffered JSON answer", async () => {
    const pending = pendingItems(1)
    useReviewStore.setState({ items: pending })
    answerWithScore(50)

    await scorePendingReviews(PROJECT, pending)

    const [config, , , , overrides] = mockStreamChat.mock.calls[0]
    expect(config).toMatchObject({ streamingEnabled: false })
    expect(overrides).toMatchObject({ temperature: 0.1, reasoning: { mode: "off" }, max_tokens: 4096 })
  })

  it("never overwrites an existing score", async () => {
    const pending = pendingItems(2)
    useReviewStore.setState({ items: [{ ...pending[0], aiScore: 10, aiTier: "drop", aiReason: "old" }, pending[1]] })
    answerWithScore(90)

    const scored = await scorePendingReviews(PROJECT, pending)

    expect(scored).toBe(1)
    expect(useReviewStore.getState().items[0]).toMatchObject({ aiScore: 10, aiReason: "old" })
  })

  it("skips a failed batch and continues with the next", async () => {
    const pending = pendingItems(SCORE_BATCH_SIZE + 1)
    useReviewStore.setState({ items: pending })
    let call = 0
    mockStreamChat.mockImplementation(async (_cfg, messages, cb) => {
      if (++call === 1) return cb.onError(new Error("HTTP 500"))
      const ids = [...(messages[0].content as string).matchAll(/id=(\S+)/g)].map((m) => m[1])
      cb.onToken(JSON.stringify({ scores: ids.map((id) => ({ id, score: 50 })) }))
      cb.onDone()
    })

    expect(await scorePendingReviews(PROJECT, pending)).toBe(1)
    expect(useActivityStore.getState().items[0]).toMatchObject({ status: "done" })
  })

  it("stops between batches when cancelled", async () => {
    const pending = pendingItems(SCORE_BATCH_SIZE * 2)
    useReviewStore.setState({ items: pending })
    const controller = new AbortController()
    mockStreamChat.mockImplementation(async (_cfg, _messages, cb) => {
      controller.abort()
      cb.onDone()
    })

    expect(await scorePendingReviews(PROJECT, pending, { signal: controller.signal })).toBe(0)
    expect(mockStreamChat).toHaveBeenCalledTimes(1)
    expect(useActivityStore.getState().items[0]).toMatchObject({ detail: "Review triage cancelled" })
  })

  it("does nothing without a usable model", async () => {
    mockGetTaskLlmConfig.mockReturnValue({ ...usableConfig, apiKey: "", model: "" })
    expect(await scorePendingReviews(PROJECT, pendingItems(3))).toBe(0)
    expect(mockStreamChat).not.toHaveBeenCalled()
  })
})
