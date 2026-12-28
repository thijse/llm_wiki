// @ts-check
// Change coupling without I/O: which files keep changing in the same commits.

/** Tests, data and text files change along with everything; they would hide the real pairs. */
const IGNORED = /\.test\.tsx?$|\.json$|\.md$|\.lock$/

/**
 * @param {string} log output of `git log --name-only --format=--%h`
 * @returns {string[][]} the code files of each commit
 */
export function parseCommits(log) {
  /** @type {string[][]} */
  const commits = []
  for (const raw of log.split(/\r?\n/)) {
    const line = raw.trim()
    if (line.startsWith("--")) commits.push([])
    else if (line && commits.length > 0 && !IGNORED.test(line)) commits[commits.length - 1]?.push(line)
  }
  return commits
}

/**
 * Pairs of files that changed together at least `minShared` times. `degree` is the share of their commits
 * they had in common (100 = always together). Commits with more than `maxFiles` files are skipped:
 * a big commit couples everything with everything.
 * @param {string[][]} commits
 * @param {{ maxFiles: number, minShared: number }} options
 */
export function couplings(commits, { maxFiles, minShared }) {
  /** @type {Map<string, number>} */
  const revisions = new Map()
  /** @type {Map<string, number>} */
  const together = new Map()
  const used = commits.filter((c) => c.length >= 2 && c.length <= maxFiles)
  for (const commit of used) {
    const files = [...new Set(commit)].sort()
    for (const f of files) revisions.set(f, (revisions.get(f) ?? 0) + 1)
    for (let i = 0; i < files.length; i++) {
      for (let j = i + 1; j < files.length; j++) {
        const key = `${files[i]}\n${files[j]}`
        together.set(key, (together.get(key) ?? 0) + 1)
      }
    }
  }
  const pairs = [...together]
    .filter(([, shared]) => shared >= minShared)
    .map(([key, shared]) => {
      const [a = "", b = ""] = key.split("\n")
      const degree = Math.round((100 * shared) / (((revisions.get(a) ?? 0) + (revisions.get(b) ?? 0)) / 2))
      return { a, b, shared, degree, acrossLanguages: a.startsWith("src-tauri/") !== b.startsWith("src-tauri/") }
    })
    .sort((x, y) => y.degree - x.degree || y.shared - x.shared || x.a.localeCompare(y.a))
  return { commits: commits.length, used: used.length, pairs }
}
