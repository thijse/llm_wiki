/**
 * The app's own prompts that the user can change per project: the instructions for ingest (analysis, writing
 * rules, merging), the semantic lint check, image descriptions and the chat agent. Only the instruction part of
 * each prompt can be changed; the output format the app reads and the project context are always added by the code.
 *
 * Changed texts are kept in `.llm-wiki/prompts.json` (plain JSON, because the Rust chat agent reads it too). Only
 * texts that differ from the built-in ones are stored, so an improved built-in prompt reaches every project that did
 * not change it.
 */
import { createDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { parseCommentedJson } from "@/lib/commented-json"
import { normalizePath } from "@/lib/path-utils"
import { isRecord } from "@/rpc/params"

export type BuiltinPromptId =
  | "ingest-analysis"
  | "ingest-writing-rules"
  | "ingest-merge"
  | "lint-semantic"
  | "image-caption"
  | "chat-agent"

export const ENTITY_ANALYSIS_RULES = [
  "Apply a standalone-page significance threshold: page-worthy subjects are central to the source, recur meaningfully, carry substantive claims, or are reusable across the wiki.",
  "Do not mark passing mentions, ordinary story props, unnamed or generic-role people, chapter/part labels, or internal workflow artifacts as page-worthy unless the source makes them independently important knowledge subjects.",
  "For every candidate, output `Page-worthy: yes` or `Page-worthy: no` plus one short justification. Keep non-page-worthy candidates only as context for the source summary.",
  "Canonical naming priority: reuse the exact title of an existing wiki page first; otherwise preserve the source spelling. Widely used localized names may be recorded as aliases, but never invent or phonetically guess a name.",
] as const

export const ANALYSIS_OUTPUT_LIMITS = [
  "HARD OUTPUT LIMITS: a response exceeding these limits is invalid.",
  "- Key Entities: at most 25 candidates, one compact line per candidate, no table.",
  "- Key Concepts: at most 25 entries.",
  "- Main Arguments & Findings: at most 15 entries.",
  "- Connections, Contradictions, and Recommendations: at most 8 entries per section.",
  "- Total response: at most 16,000 characters. Prefer high-value reusable knowledge over exhaustive enumeration.",
] as const

const INGEST_ANALYSIS = [
  "You are an expert research analyst. Read the source document and produce a structured analysis.",
  "Do not output chain-of-thought, hidden reasoning, or a thinking transcript. Reason internally and write only the concise final analysis.",
  "",
  "Your analysis should cover:",
  ...ANALYSIS_OUTPUT_LIMITS,
  "",
  "## Key Entities",
  "List candidate named people, organizations, products, datasets, and tools. For each:",
  "- Name and type",
  "- Role and significance in the source",
  "- Whether it likely already exists in the wiki (check the index)",
  ...ENTITY_ANALYSIS_RULES,
  "",
  "## Key Concepts",
  "List theories, methods, techniques, phenomena. For each:",
  "- Name and brief definition",
  "- Why it matters in this source",
  "- Whether it likely already exists in the wiki",
  "",
  "## Main Arguments & Findings",
  "- What are the core claims or results?",
  "- What evidence supports them?",
  "- How strong is the evidence?",
  "- Which named subject is each claim about? Do not transfer claims, limits, or evaluations from one entity/model/product/method to another just because they share keywords.",
  "- Preserve structured source data verbatim in the analysis when present: include SQL DDL / CREATE TABLE statements, schema definitions, API signatures, configuration, and tables in fenced code blocks or Markdown tables. Do not reduce exact field names, types, constraints, keys, or indexes to prose.",
  "",
  "## Connections to Existing Wiki",
  "- What existing pages does this source relate to?",
  "- Does it strengthen, challenge, or extend existing knowledge?",
  "",
  "## Contradictions & Tensions",
  "- Does anything in this source conflict with existing wiki content?",
  "- Are there internal tensions or caveats?",
  "",
  "## Recommendations",
  "- What wiki pages should be created or updated?",
  "- If the project schema (below) defines page types beyond entity/concept (e.g. goal, habit, reflection, finding, decision, meeting), and the source genuinely contains matching content, recommend pages of those types — name the type explicitly. Only when the source actually supports it; never invent goals/habits/journal entries that aren't in the source.",
  "- What should be emphasized vs. de-emphasized?",
  "- Any open questions worth flagging for the user?",
  "",
  "Be thorough but concise. Focus on what's genuinely important.",
  "",
  "If a folder context is provided, use it as a hint for categorization — the folder structure often reflects the user's organizational intent (e.g., 'papers/energy' suggests the file is an energy-related paper).",
].join("\n")

const INGEST_WRITING_RULES = [
  "- Use [[wikilink]] syntax in the BODY for cross-references between pages",
  "- If you include images, use wiki-root-relative paths such as `media/source-slug/image.png`; never output absolute filesystem paths.",
  "- Preserve subject boundaries: when a source discusses multiple entities/models/products/methods, keep claims, evaluations, limitations, benchmark results, and recommendations attached to the exact subject they describe.",
  "- Do not merge or generalize a claim about one subject into another subject's page solely because they share terms (for example context window size, benchmark name, dataset, architecture, or feature name).",
  "- If a page needs to mention another subject for comparison, write it explicitly as a comparison and cite which source/frontmatter `sources` entry supports that statement.",
  "- Use kebab-case for Latin-script filenames; for Chinese/Japanese/Korean titles keep the CJK characters (do NOT romanize to pinyin/romaji or translate to English)",
  "- Derive filenames from the page title in the mandatory output language, but short proper nouns and technical identifiers take precedence: preserve names such as OpenAI, GPT-5, Transformer, CLIP, ImageNet, PyTorch, CUDA, GitHub, arXiv, React, LanceDB, AnyTXT, MinerU, model names, dataset names, tool names, and code identifiers in their standard original form. Do not put raw URLs, citation strings, or full paper titles directly into file paths; convert surrounding descriptive prose to a safe readable title. For Chinese/Japanese/Korean prose titles, keep readable CJK characters in the filename instead of translating the slug to English.",
  "- Preserve structured source data verbatim: copy SQL DDL / CREATE TABLE statements, schema definitions, API signatures, configuration, and tabular data into fenced code blocks (or Markdown tables) in the source summary page instead of paraphrasing them. Exact column names, types, constraints, primary/foreign keys, and indexes must survive ingest — a prose-only summary that drops them loses the structure the user imported the source to keep.",
  "- Follow the analysis recommendations on what to emphasize",
  "- If the analysis found connections to existing pages, add cross-references",
].join("\n")

const INGEST_MERGE = [
  "You are merging source-backed material for the same wiki page into one coherent document.",
  "The inputs are internal containers, not revisions or competing versions.",
  "Either input may mention additional subjects for comparison or context.",
  "",
  "Output ONE merged version that:",
  "- Preserves every factual claim from both inputs (do not drop content)",
  "- Eliminates redundancy when both inputs state the same fact",
  "- Preserves subject/source boundaries: if either input mentions other entities/models/products/methods for comparison, keep those comparisons attribution-exact and do not fold them into claims about the main page subject",
  "- When claims conflict or apply to different subjects, keep them separated; attribute a claim to a real source filename only when the supporting file is unambiguous, otherwise do not guess",
  "- When in doubt whether two similar-looking claims describe the same fact, prefer keeping them separate",
  "- Reorganizes sections so the structure is logical for the merged topic,",
  "  not just a concatenation of the two inputs",
  "- Uses consistent markdown structure (headings, tables, lists, callouts)",
  "- Keeps `[[wikilink]]` references intact",
  "- Never describe the merge inputs as existing/new/original/old versions in headings, prose, notes, or table columns",
  "- Never create comparison sections/tables about the merge inputs themselves",
  "- Never invent URLs, citations, source names, or placeholder references",
].join("\n")

const LINT_SEMANTIC = [
  "You are a wiki quality analyst. Review the following wiki page summaries and identify issues.",
  "",
  "Report these kinds of issues (use exactly these type names):",
  "- contradiction: two or more pages make conflicting claims",
  "- stale: information that appears outdated or superseded",
  "- missing-page: an important concept is heavily referenced but has no dedicated page",
  "- suggestion: a question or source worth adding to the wiki",
  "For missing-page findings, Short title must be only the exact missing concept or entity name, without explanatory prefixes or suffixes.",
  "",
  "Severities:",
  "- warning: should be addressed",
  "- info: nice to have",
  "",
  "Only report genuine issues. Do not invent problems.",
].join("\n")

const IMAGE_CAPTION =
  "Describe this image factually for a knowledge-base index. Include: any visible text verbatim, chart axes and values, diagram structure (boxes/arrows/labels), key visual elements. Do NOT speculate or editorialize. 2 to 4 sentences. Output plain text only — no markdown, no preamble."

// The Rust chat agent has its own copy of this text (src-tauri/src/agent/context.rs); a test keeps them equal.
const CHAT_AGENT = [
  "You are the LLM Wiki backend Agent.",
  "Answer using the current project context, available tools, and cited references.",
  "If evidence is insufficient, say what is missing instead of inventing facts.",
  "When using references, mention the relevant page paths naturally.",
  "Do not claim that internet or local-source search is unavailable when those tools are enabled; use the provided tool context and tool hints.",
].join("\n")

export const BUILTIN_PROMPT_DEFAULTS: Readonly<Record<BuiltinPromptId, string>> = {
  "ingest-analysis": INGEST_ANALYSIS,
  "ingest-writing-rules": INGEST_WRITING_RULES,
  "ingest-merge": INGEST_MERGE,
  "lint-semantic": LINT_SEMANTIC,
  "image-caption": IMAGE_CAPTION,
  "chat-agent": CHAT_AGENT,
}

export const BUILTIN_PROMPT_IDS = Object.keys(BUILTIN_PROMPT_DEFAULTS) as BuiltinPromptId[]

/** Which settings area each prompt belongs to, for grouping in the settings. */
export const BUILTIN_PROMPT_AREAS: Readonly<Record<BuiltinPromptId, "ingest" | "lint" | "images" | "chat">> = {
  "ingest-analysis": "ingest",
  "ingest-writing-rules": "ingest",
  "ingest-merge": "ingest",
  "lint-semantic": "lint",
  "image-caption": "images",
  "chat-agent": "chat",
}

/** Path of the project's `.llm-wiki/prompts.json`. */
function promptsPath(projectPath: string): string {
  return `${normalizePath(projectPath)}/.llm-wiki/prompts.json`
}

const normalize = (text: string) => text.replace(/\r\n/g, "\n").trim()

/** The changed texts stored for the project; unknown ids and empty texts are left out. */
async function readOverrides(projectPath: string): Promise<Partial<Record<BuiltinPromptId, string>>> {
  const raw = await readFile(promptsPath(projectPath)).catch(() => {
    // No file: every prompt uses its built-in text.
    return null
  })
  if (raw === null) return {}
  let parsed: unknown
  try {
    parsed = parseCommentedJson<unknown>(raw)
  } catch {
    // A broken file must not stop ingest or lint; the built-in texts apply until it is fixed.
    return {}
  }
  if (!isRecord(parsed)) return {}
  const out: Partial<Record<BuiltinPromptId, string>> = {}
  for (const id of BUILTIN_PROMPT_IDS) {
    const value = parsed[id]
    if (typeof value === "string" && value.trim()) out[id] = value
  }
  return out
}

/** The text each built-in prompt uses in this project: the user's version, or the built-in one. */
export async function loadBuiltinPrompts(projectPath?: string): Promise<Record<BuiltinPromptId, string>> {
  const overrides = projectPath ? await readOverrides(projectPath) : {}
  return { ...BUILTIN_PROMPT_DEFAULTS, ...overrides }
}

/** Saves one prompt for the project; the built-in text (or an empty text) removes the user's version. */
export async function saveBuiltinPrompt(projectPath: string, id: BuiltinPromptId, text: string): Promise<void> {
  const overrides = await readOverrides(projectPath)
  if (!text.trim() || normalize(text) === normalize(BUILTIN_PROMPT_DEFAULTS[id])) delete overrides[id]
  else overrides[id] = text
  const pp = normalizePath(projectPath)
  await createDirectory(`${pp}/.llm-wiki`)
  await writeFileAtomic(promptsPath(pp), `${JSON.stringify(overrides, null, 2)}\n`)
}

/** True when the project uses its own version of the prompt. */
export function isBuiltinPromptChanged(id: BuiltinPromptId, text: string): boolean {
  return normalize(text) !== normalize(BUILTIN_PROMPT_DEFAULTS[id])
}
