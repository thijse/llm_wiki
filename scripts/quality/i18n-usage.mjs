// @ts-check
// Translation bundle report without I/O: keys no code seems to use, and translations that are still English.

/**
 * Flattens a nested bundle to "a.b.c" keys with their text.
 * @param {unknown} bundle
 * @param {string} [prefix]
 * @returns {[string, string][]}
 */
export function flatten(bundle, prefix = "") {
  if (bundle === null || typeof bundle !== "object") return []
  return Object.entries(/** @type {Record<string, unknown>} */ (bundle)).flatMap(([k, v]) => {
    const key = prefix ? `${prefix}.${k}` : k
    return v !== null && typeof v === "object" ? flatten(v, key) : typeof v === "string" ? [[key, v]] : []
  })
}

/** i18next plural endings: the code asks for the bare key and i18next adds these. */
const PLURAL = /_(zero|one|two|few|many|other|plural)$/

/**
 * Keys whose full name never appears in the source, and whose parent is never built dynamically
 * (`` t(`sidebar.typeLabels.${type}`) `` uses every key under `sidebar.typeLabels`).
 * @param {string[]} keys
 * @param {string} source all source files joined
 */
export function possiblyUnused(keys, source) {
  const dynamicParents = [...source.matchAll(/[`"']([\w.]+)\.\$\{/g)].map((m) => `${m[1]}.`)
  return keys.filter((key) => {
    const bare = key.replace(PLURAL, "")
    if (source.includes(`"${bare}"`) || source.includes(`'${bare}'`) || source.includes(`\`${bare}\``)) return false
    return !dynamicParents.some((parent) => bare.startsWith(parent))
  })
}

/**
 * Keys whose translation is exactly the English text. Short texts (names, "OK", "API key") are often
 * the same in every language, so only texts of four words or more count.
 * @param {[string, string][]} english
 * @param {Map<string, string>} translated
 */
export function stillEnglish(english, translated) {
  return english.filter(([key, text]) => text.trim().split(/\s+/).length >= 4 && translated.get(key) === text).map(([key]) => key)
}
