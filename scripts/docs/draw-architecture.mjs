// Draws the LLM Wiki method diagram shown in the READMEs, in four languages.
// Each language becomes an HTML page that a headless Chromium browser (Chrome, Edge or Chromium) saves as
// assets/llm_wiki_arch*.png. Run `npm run docs:diagram`; set CHROME_PATH when the browser is not found.
import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const ASSETS = fileURLToPath(new URL("../../assets/", import.meta.url))
const FILE_NAMES = { en: "llm_wiki_arch.png", zh: "llm_wiki_arch_cn.png", ja: "llm_wiki_arch_ja.png", ko: "llm_wiki_arch_ko.png" }
const W = 2500
const H = 1310

const T = {
  en: {
    font: "'Segoe UI', 'Helvetica Neue', Arial, 'Noto Sans', sans-serif",
    title: "LLM Wiki method",
    subtitle: "A pattern for building a knowledge base with an LLM · Markdown + Obsidian · people and AI work together",
    layersTitle: "Three layers",
    layers: [
      ["Raw sources", "your originals", "Articles, papers, notes, mail and chats you collect · never changed · the LLM only reads them"],
      ["Wiki", "Markdown written by the LLM", "Summaries, entity and concept pages, comparisons · the LLM keeps it up to date · you read it"],
      ["Schema", "schema.md + purpose.md", "Rules, page types and goals · you and the LLM improve them together"],
    ],
    opsTitle: "Three operations",
    ops: [
      ["Ingest", "Add a source → the LLM reads it, writes summaries and updates the index · one source can touch 10 to 15 pages"],
      ["Query", "Ask the wiki → search, combine and cite · good answers are saved back as new pages"],
      ["Lint", "Regular health check: contradictions, outdated facts, orphan pages, missing links · a weekly review of hub pages · the LLM suggests new questions"],
    ],
    indexTitle: "Index and log",
    index: [
      ["index.md", "By content · a list of every page · the LLM reads the index first, then the pages"],
      ["log.md", "By time · an append-only record · ## [date] type | title"],
    ],
    rolesTitle: "Who does what",
    roles: [
      ["You (person)", "Choose sources · ask questions · set the direction · decide unclear items"],
      ["LLM (AI)", "Summarize · cross-link · file · keep everything consistent"],
      ["Plugins (helpers)", "Bring in mail, chats, tasks and folders · tidy lists"],
    ],
    flowTitle: "How ingest works",
    flow: [
      ["New source", "your files or a plugin"],
      ["Triage", "skip noise, weekly digest, hide secrets"],
      ["LLM analyzes", "step 1"],
      ["LLM writes", "step 2"],
    ],
    outputs: ["Summary page", "Entity pages × N", "Concept pages", "Update index + log"],
    review: "Unsure? → Review page",
    flowCaption: "One source can touch 10 to 15 wiki pages",
    usesTitle: "What people use it for",
    uses: [
      ["Personal growth", "journal, health, mindset"],
      ["Deep research", "papers, reports, a growing thesis"],
      ["Reading companion", "characters, themes, chapters"],
      ["Team knowledge", "chats, meetings, documents"],
      ["Competitor analysis", "research, comparisons"],
      ["Trip planning", "routes, sights, tips"],
      ["Course notes", "build up a subject"],
      ["Any hobby", "grow knowledge over time"],
    ],
    insightTitle: "Key insight",
    insight: [
      "The hard part of keeping a knowledge base is not reading or thinking. It is the bookkeeping: updating links, keeping pages consistent, and noting contradictions.",
      "People give up on wikis because the upkeep grows faster than the value. An LLM does not get bored, does not forget, and can update 15 files in one go, so upkeep costs almost nothing.",
    ],
  },
  zh: {
    font: "'Microsoft YaHei', 'PingFang SC', 'Noto Sans CJK SC', 'Noto Sans SC', sans-serif",
    title: "LLM Wiki 方法论",
    subtitle: "通用的 LLM 知识库构建模式 · Markdown + Obsidian · 人机协作",
    layersTitle: "三层架构",
    layers: [
      ["Raw Sources", "原始来源", "你收集的文章、论文、笔记、邮件和聊天 · 不可变 · LLM 只读"],
      ["Wiki 层", "LLM 生成的 Markdown", "综述 / 实体页 / 概念页 / 比较 · LLM 负责维护 · 你阅读"],
      ["Schema 层", "schema.md + purpose.md", "规则 / 页面类型 / 目标 · 你和 LLM 共同演化"],
    ],
    opsTitle: "三大操作",
    ops: [
      ["Ingest 摄入", "投入源文档 → LLM 读取、写摘要、更新索引 · 一个源可能触及 10-15 个 wiki 页面"],
      ["Query 查询", "向 wiki 提问 → 搜索、综合、引用 · 好的回答归档回 wiki 成为新页面"],
      ["Lint 维护", "定期健康检查：矛盾、过时、孤儿页、缺失引用 · 每周检查中心页面 · LLM 建议新问题和新来源"],
    ],
    indexTitle: "索引与日志",
    index: [
      ["index.md", "内容导向 · 所有页面的目录 · LLM 先读索引再查页"],
      ["log.md", "时间导向 · 追加记录操作历史 · ## [日期] 类型 | 标题"],
    ],
    rolesTitle: "角色分工",
    roles: [
      ["你（人类）", "策划来源 · 提出问题 · 引导方向 · 裁决拿不准的条目"],
      ["LLM（AI）", "总结 · 交叉引用 · 归档 · 维护一致性"],
      ["插件（助手）", "带入邮件、聊天、任务和文件夹 · 整理列表"],
    ],
    flowTitle: "Ingest 摄入流程",
    flow: [
      ["新资料", "你的文件或插件"],
      ["筛选", "跳过噪音、每周摘要、隐藏机密"],
      ["LLM 分析", "第一步"],
      ["LLM 写入", "第二步"],
    ],
    outputs: ["摘要页", "实体页 × N", "概念页", "更新 index + log"],
    review: "拿不准？→ 审核页面",
    flowCaption: "一个源文档可能触及 10-15 个 wiki 页面",
    usesTitle: "应用场景",
    uses: [
      ["个人成长", "日记、健康、心理"],
      ["深度研究", "论文、报告、演化论点"],
      ["读书伴侣", "人物、主题、情节"],
      ["团队知识库", "聊天、会议、文档"],
      ["竞品分析", "尽职调查、对比"],
      ["旅行规划", "行程、景点、攻略"],
      ["课程笔记", "知识体系构建"],
      ["兴趣深潜", "任何知识积累"],
    ],
    insightTitle: "核心洞察",
    insight: [
      "维护知识库的瓶颈不是阅读或思考，而是记账：更新引用、保持一致、标注矛盾。",
      "人类放弃 wiki，是因为维护负担增长得比价值更快。LLM 不厌烦、不遗忘、一次能改 15 个文件，维护成本趋近于零。",
    ],
  },
  ja: {
    font: "'Yu Gothic UI', 'Yu Gothic', 'Meiryo', 'Hiragino Sans', 'Noto Sans CJK JP', 'Noto Sans JP', sans-serif",
    title: "LLM Wiki の考え方",
    subtitle: "LLM で知識ベースを作るための汎用パターン · Markdown + Obsidian · 人と AI の協働",
    layersTitle: "3 層構造",
    layers: [
      ["Raw Sources", "元資料", "あなたが集めた記事・論文・メモ・メール・チャット · 変更しない · LLM は読むだけ"],
      ["Wiki 層", "LLM が書く Markdown", "要約・エンティティ・概念・比較ページ · LLM が保守 · あなたは読む"],
      ["Schema 層", "schema.md + purpose.md", "ルール・ページの種類・目的 · あなたと LLM で育てる"],
    ],
    opsTitle: "3 つの操作",
    ops: [
      ["Ingest 取り込み", "資料を追加 → LLM が読み、要約を書き、索引を更新 · 1 つの資料で 10〜15 ページに反映"],
      ["Query 質問", "Wiki に質問 → 検索・統合・引用 · よい回答は新しいページとして保存"],
      ["Lint 点検", "定期的な健康診断: 矛盾・古い情報・孤立ページ・リンク切れ · 週に一度ハブページを見直す · LLM が新しい問いを提案"],
    ],
    indexTitle: "索引とログ",
    index: [
      ["index.md", "内容別 · 全ページの目次 · LLM はまず索引を読む"],
      ["log.md", "時系列 · 操作の履歴を追記 · ## [日付] 種類 | タイトル"],
    ],
    rolesTitle: "役割分担",
    roles: [
      ["あなた（人）", "資料を選ぶ · 質問する · 方向を決める · 迷う項目を判断"],
      ["LLM（AI）", "要約 · 相互リンク · 整理 · 一貫性を保つ"],
      ["プラグイン", "メール・チャット・タスク・フォルダを取り込む · リストを整える"],
    ],
    flowTitle: "取り込みの流れ",
    flow: [
      ["新しい資料", "ファイルかプラグイン"],
      ["選別", "ノイズ除去・週次まとめ・機密を隠す"],
      ["LLM が分析", "ステップ 1"],
      ["LLM が執筆", "ステップ 2"],
    ],
    outputs: ["要約ページ", "エンティティ × N", "概念ページ", "index + log を更新"],
    review: "迷ったら → レビュー画面",
    flowCaption: "1 つの資料が 10〜15 の Wiki ページに反映されることも",
    usesTitle: "使い道",
    uses: [
      ["自己成長", "日記・健康・心"],
      ["深いリサーチ", "論文・レポート・仮説の進化"],
      ["読書の友", "登場人物・テーマ・章"],
      ["チームの知識", "チャット・会議・文書"],
      ["競合分析", "調査・比較"],
      ["旅行計画", "行程・名所・コツ"],
      ["講義ノート", "体系的な理解"],
      ["趣味の探求", "あらゆる知識の蓄積"],
    ],
    insightTitle: "核心となる考え",
    insight: [
      "知識ベースを保つうえで難しいのは、読むことや考えることではなく記録の手間です。リンクを更新し、内容をそろえ、矛盾を書き留めることです。",
      "人が Wiki をやめるのは、手間が価値より早く増えるからです。LLM は飽きず、忘れず、一度に 15 のファイルを直せるので、保守の手間はほぼゼロになります。",
    ],
  },
  ko: {
    font: "'Malgun Gothic', 'Apple SD Gothic Neo', 'Noto Sans CJK KR', 'Noto Sans KR', sans-serif",
    title: "LLM Wiki 방법론",
    subtitle: "LLM으로 지식 베이스를 만드는 일반적인 패턴 · Markdown + Obsidian · 사람과 AI의 협업",
    layersTitle: "3계층 구조",
    layers: [
      ["Raw Sources", "원본 자료", "직접 모은 글·논문·메모·메일·채팅 · 바뀌지 않음 · LLM은 읽기만 함"],
      ["Wiki 계층", "LLM이 쓰는 Markdown", "요약·엔티티·개념·비교 페이지 · LLM이 관리 · 사용자는 읽음"],
      ["Schema 계층", "schema.md + purpose.md", "규칙·페이지 종류·목표 · 사용자와 LLM이 함께 다듬음"],
    ],
    opsTitle: "3가지 작업",
    ops: [
      ["Ingest 인제스트", "자료 추가 → LLM이 읽고 요약을 쓰고 색인 갱신 · 자료 하나가 10~15개 페이지에 반영"],
      ["Query 질문", "Wiki에 질문 → 검색·종합·인용 · 좋은 답변은 새 페이지로 저장"],
      ["Lint 점검", "정기 점검: 모순·오래된 정보·고립 페이지·빠진 링크 · 매주 허브 페이지 검토 · LLM이 새 질문을 제안"],
    ],
    indexTitle: "색인과 로그",
    index: [
      ["index.md", "내용 기준 · 모든 페이지의 목차 · LLM은 색인을 먼저 읽음"],
      ["log.md", "시간 기준 · 작업 기록을 덧붙임 · ## [날짜] 종류 | 제목"],
    ],
    rolesTitle: "역할 분담",
    roles: [
      ["사용자(사람)", "자료 선택 · 질문 · 방향 설정 · 애매한 항목 결정"],
      ["LLM(AI)", "요약 · 교차 링크 · 정리 · 일관성 유지"],
      ["플러그인(도우미)", "메일·채팅·작업·폴더 가져오기 · 목록 정리"],
    ],
    flowTitle: "인제스트 흐름",
    flow: [
      ["새 자료", "내 파일 또는 플러그인"],
      ["분류", "잡음 제거, 주간 요약, 비밀 가리기"],
      ["LLM 분석", "1단계"],
      ["LLM 작성", "2단계"],
    ],
    outputs: ["요약 페이지", "엔티티 × N", "개념 페이지", "index + log 갱신"],
    review: "애매하면 → Review 화면",
    flowCaption: "자료 하나가 10~15개 Wiki 페이지에 반영될 수 있음",
    usesTitle: "활용 사례",
    uses: [
      ["자기 계발", "일기·건강·마음"],
      ["심층 연구", "논문·보고서·발전하는 가설"],
      ["독서 동반자", "인물·주제·장"],
      ["팀 지식 베이스", "채팅·회의·문서"],
      ["경쟁사 분석", "조사·비교"],
      ["여행 계획", "일정·명소·팁"],
      ["강의 노트", "체계적인 정리"],
      ["취미 탐구", "어떤 지식이든 쌓기"],
    ],
    insightTitle: "핵심 통찰",
    insight: [
      "지식 베이스를 유지할 때 어려운 것은 읽거나 생각하는 일이 아니라 기록 관리입니다. 링크를 갱신하고, 내용을 맞추고, 모순을 적어 두는 일입니다.",
      "사람들이 Wiki를 포기하는 이유는 관리 부담이 가치보다 빨리 늘어나기 때문입니다. LLM은 지루해하지 않고, 잊지 않으며, 한 번에 15개 파일을 고칠 수 있어 관리 비용이 거의 들지 않습니다.",
    ],
  },
}

/** Escapes text for use inside HTML. */
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
const COLORS = {
  purple: ["#e9e3ff", "#8b6cf0", "#4b2fb3"],
  green: ["#d9f7dd", "#45c25a", "#1f7a32"],
  orange: ["#ffe6c7", "#f29b30", "#a35a00"],
  teal: ["#d4f6ee", "#34b99a", "#16735e"],
  yellow: ["#fff3c4", "#e8b923", "#8a6a00"],
  blue: ["#dcecff", "#4b93f0", "#1d5bb0"],
  pink: ["#ffe1ea", "#ee6f93", "#a3274a"],
  magenta: ["#f8e1ff", "#c56be0", "#7d2a99"],
}
/** Wraps inner HTML in a rounded box in one of the named colours. */
const box = (color, inner, extra = "") => {
  const [bg, border, ink] = COLORS[color]
  return `<div class="box ${extra}" style="background:${bg};border-color:${border};--ink:${ink}">${inner}</div>`
}

/** Builds the whole diagram page for one language. */
function page(t) {
  const layerColors = ["purple", "green", "orange"]
  const opColors = ["purple", "green", "orange"]
  const useColors = ["purple", "teal", "blue", "orange", "pink", "magenta", "yellow", "green"]
  const layers = t.layers
    .map(([name, tag, desc], i) => box(layerColors[i], `<div class="h"><b>${esc(name)}</b> <span>${esc(tag)}</span></div><div class="d">${esc(desc)}</div>`) + (i < 2 ? `<div class="down">↓</div>` : ""))
    .join("")
  const ops = t.ops
    .map(([name, desc], i) => box(opColors[i], `<div class="dot" style="background:${COLORS[opColors[i]][1]}"></div><div><div class="h"><b>${esc(name)}</b></div><div class="d">${esc(desc)}</div></div>`, "row"))
    .join("")
  const index = t.index.map(([n, d], i) => box(i === 0 ? "teal" : "yellow", `<div class="h"><b>${esc(n)}</b></div><div class="d">${esc(d)}</div>`)).join("")
  const roles = t.roles.map(([n, d], i) => box(["purple", "blue", "green"][i], `<div class="h c"><b>${esc(n)}</b></div><div class="d c">${esc(d)}</div>`)).join("")
  const flow = t.flow
    .map(([n, d], i) => box(["orange", "pink", "purple", "green"][i], `<div class="h c"><b>${esc(n)}</b></div><div class="d c">${esc(d)}</div>`, "step") + (i < t.flow.length - 1 ? `<div class="arrow">→</div>` : ""))
    .join("")
  const outputs = t.outputs.map((o, i) => box(i === 3 ? "yellow" : "teal", `<div class="h c">${esc(o)}</div>`, "out")).join("")
  const uses = t.uses.map(([n, d], i) => box(useColors[i], `<div class="h"><b>${esc(n)}</b></div><div class="d">${esc(d)}</div>`, "use")).join("")
  return `<!doctype html><html><head><meta charset="utf-8"><style>
* { box-sizing: border-box; margin: 0; }
body { width: ${W}px; height: ${H}px; background: #fff; font-family: ${t.font}; color: #222; padding: 28px 40px; }
.top { text-align: center; margin-bottom: 22px; }
.top h1 { font-size: 54px; font-weight: 700; letter-spacing: 1px; }
.top p { font-size: 25px; color: #555; margin-top: 6px; }
.grid1 { display: grid; grid-template-columns: 1fr 1fr 0.95fr; gap: 26px; }
.grid2 { display: grid; grid-template-columns: 1.05fr 1fr; gap: 26px; margin-top: 26px; }
.panel { border-radius: 26px; padding: 18px 22px 22px; }
.panel > h2 { text-align: center; font-size: 30px; font-weight: 700; margin-bottom: 14px; }
.box { border: 3px solid; border-radius: 18px; padding: 12px 18px; }
.box .h { font-size: 25px; color: var(--ink); }
.box .h span { font-weight: 400; margin-left: 10px; }
.box .d { font-size: 20.5px; color: #333; margin-top: 4px; line-height: 1.35; }
.c { text-align: center; }
.down { text-align: center; font-size: 26px; color: #888; line-height: 1.1; }
.row { display: flex; gap: 16px; align-items: center; margin-bottom: 14px; }
.row:last-child { margin-bottom: 0; }
.dot { flex: 0 0 46px; height: 46px; border-radius: 50%; }
.side { display: flex; flex-direction: column; gap: 26px; }
.pair { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
.trio { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 12px; }
.trio .d { font-size: 18.5px; }
.flow { display: flex; align-items: stretch; gap: 8px; }
.step { flex: 1; display: flex; flex-direction: column; justify-content: center; }
.arrow { align-self: center; font-size: 34px; color: #777; }
.branch { text-align: center; font-size: 30px; color: #888; margin: 6px 0 4px; letter-spacing: 120px; }
.outs { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; }
.out .h { font-size: 22px; }
.foot { display: flex; justify-content: space-between; align-items: center; margin-top: 14px; font-size: 21px; color: #555; }
.review { border: 2px dashed #ee6f93; border-radius: 12px; padding: 6px 14px; color: #a3274a; }
.uses { display: grid; grid-template-columns: repeat(4, 1fr); gap: 14px; }
.use .h { font-size: 23px; }
.use .d { font-size: 19px; }
.insight { margin-top: 26px; position: relative; }
.insight h2 { text-align: center; font-size: 30px; margin-bottom: 10px; }
.insight .box { background: #fff8d6; border-color: #e8b923; padding: 16px 28px; }
.insight p { font-size: 22.5px; line-height: 1.5; }
.credit { position: absolute; right: 30px; top: 6px; font-size: 21px; color: #888; }
</style></head><body>
<div class="top"><h1>${esc(t.title)}</h1><p>${esc(t.subtitle)}</p></div>
<div class="grid1">
  <div class="panel" style="background:#f6f4ff"><h2 style="color:#4b2fb3">${esc(t.layersTitle)}</h2>${layers}</div>
  <div class="panel" style="background:#f3f8ff"><h2 style="color:#1d5bb0">${esc(t.opsTitle)}</h2>${ops}</div>
  <div class="side">
    <div class="panel" style="background:#f1fbf3"><h2 style="color:#1f7a32">${esc(t.indexTitle)}</h2><div class="pair">${index}</div></div>
    <div class="panel" style="background:#fffbea"><h2 style="color:#8a6a00">${esc(t.rolesTitle)}</h2><div class="trio">${roles}</div></div>
  </div>
</div>
<div class="grid2">
  <div class="panel" style="background:#f5f9ff"><h2 style="color:#1d5bb0">${esc(t.flowTitle)}</h2>
    <div class="flow">${flow}</div>
    <div class="branch">↙ ↓ ↓ ↘</div>
    <div class="outs">${outputs}</div>
    <div class="foot"><span>${esc(t.flowCaption)}</span><span class="review">${esc(t.review)}</span></div>
  </div>
  <div class="panel" style="background:#f4fbf6"><h2 style="color:#1f7a32">${esc(t.usesTitle)}</h2><div class="uses">${uses}</div></div>
</div>
<div class="insight"><h2>${esc(t.insightTitle)}</h2><span class="credit">@nash_su</span>
  <div class="box">${t.insight.map((l) => `<p>${esc(l)}</p>`).join("")}</div>
</div>
</body></html>`
}

/** Finds a Chromium-based browser: CHROME_PATH first, then the usual install places on Windows, macOS and Linux. */
function findBrowser() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH
  const candidates = {
    win32: [
      join(process.env["ProgramFiles"] ?? "C:/Program Files", "Google/Chrome/Application/chrome.exe"),
      join(process.env["ProgramFiles(x86)"] ?? "C:/Program Files (x86)", "Google/Chrome/Application/chrome.exe"),
      join(process.env["ProgramFiles(x86)"] ?? "C:/Program Files (x86)", "Microsoft/Edge/Application/msedge.exe"),
      join(process.env["ProgramFiles"] ?? "C:/Program Files", "Microsoft/Edge/Application/msedge.exe"),
    ],
    darwin: [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ],
  }[process.platform]
  if (candidates) return candidates.find((p) => existsSync(p))
  // Linux and other systems: look for the usual command names on the PATH.
  for (const name of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge"]) {
    if (spawnSync("which", [name], { encoding: "utf8" }).status === 0) return name
  }
  return undefined
}

/** Waits until the browser writes the remote-control port file into its profile folder, and returns its address. */
async function waitForDevTools(profile) {
  const file = join(profile, "DevToolsActivePort")
  for (let i = 0; i < 300; i++) {
    if (existsSync(file)) {
      const [port, path] = readFileSync(file, "utf8").split("\n")
      if (port && path) return `ws://127.0.0.1:${port.trim()}${path.trim()}`
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error("the browser did not open its remote-control port within 30 seconds")
}

/** Opens a remote-control connection and returns a function that sends one command and waits for its answer. */
async function connect(url) {
  const ws = new WebSocket(url)
  await new Promise((resolve, reject) => {
    ws.onopen = resolve
    ws.onerror = () => reject(new Error(`cannot connect to ${url}`))
  })
  let nextId = 1
  const pending = new Map()
  const waiters = []
  ws.onmessage = (msg) => {
    const data = JSON.parse(String(msg.data))
    if (data.id && pending.has(data.id)) {
      const { resolve, reject } = pending.get(data.id)
      pending.delete(data.id)
      if (data.error) reject(new Error(data.error.message))
      else resolve(data.result)
    } else if (data.method) {
      for (const w of waiters.filter((w) => w.method === data.method)) {
        waiters.splice(waiters.indexOf(w), 1)
        w.resolve(data.params)
      }
    }
  }
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params, sessionId }))
    })
  const once = (method) => new Promise((resolve) => waiters.push({ method, resolve }))
  return { send, once, close: () => ws.close() }
}

/** Draws every language with one browser. A fixed page size gives the same image size in Chrome, Edge and Chromium. */
async function drawAll(browser, work) {
  const profile = join(work, "profile")
  const child = spawn(
    browser,
    ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"],
    { stdio: "ignore" },
  )
  try {
    const cdp = await connect(await waitForDevTools(profile))
    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" })
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true })
    await cdp.send("Page.enable", {}, sessionId)
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 1, mobile: false }, sessionId)
    for (const [lang, t] of Object.entries(T)) {
      const html = join(work, `arch-${lang}.html`)
      writeFileSync(html, page(t), "utf8")
      const loaded = cdp.once("Page.loadEventFired")
      await cdp.send("Page.navigate", { url: pathToFileURL(html).href }, sessionId)
      await loaded
      await cdp.send("Runtime.evaluate", { expression: "document.fonts.ready.then(() => true)", awaitPromise: true }, sessionId)
      const shot = await cdp.send("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: W, height: H, scale: 1 } }, sessionId)
      const png = join(ASSETS, FILE_NAMES[lang])
      writeFileSync(png, Buffer.from(shot.data, "base64"))
      console.log(`${lang}: ${png}`)
    }
    await cdp.send("Browser.close").catch(() => {
      // The browser may close the connection before it answers; the process is ended below anyway.
    })
    cdp.close()
  } finally {
    child.kill()
  }
}

const browser = findBrowser()
if (!browser) {
  console.error("No Chrome, Edge or Chromium found. Set CHROME_PATH to the browser program and run again.")
  process.exit(1)
}
const work = mkdtempSync(join(tmpdir(), "llm-wiki-diagram-"))
try {
  await drawAll(browser, work)
} catch (err) {
  console.error(`Drawing the diagram failed: ${err instanceof Error ? err.message : String(err)}`)
  process.exitCode = 1
} finally {
  // The browser can hold its profile files for a moment after it exits.
  await new Promise((r) => setTimeout(r, 500))
  rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
