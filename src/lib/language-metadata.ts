/**
 * Facts about each output language the app offers: the name to use in model prompts, the HTML language code,
 * whether text runs left to right or right to left, and which writing system it uses.
 */
export type TextDirection = "ltr" | "rtl"

interface LanguageMetadata {
  promptName: string
  htmlLang?: string
  direction: TextDirection
  scriptFamily: "arabic" | "cjk" | "latin" | "other"
}

const LANGUAGE_METADATA: Record<string, LanguageMetadata> = {
  English: {
    promptName: "English",
    htmlLang: "en",
    direction: "ltr",
    scriptFamily: "latin",
  },
  Arabic: {
    promptName: "Arabic / العربية",
    htmlLang: "ar",
    direction: "rtl",
    scriptFamily: "arabic",
  },
  Persian: {
    promptName: "Persian (Farsi / فارسی)",
    htmlLang: "fa",
    direction: "rtl",
    scriptFamily: "arabic",
  },
  Hebrew: {
    promptName: "Hebrew / עברית",
    htmlLang: "he",
    direction: "rtl",
    scriptFamily: "other",
  },
  Chinese: {
    promptName: "Chinese",
    htmlLang: "zh-Hans",
    direction: "ltr",
    scriptFamily: "cjk",
  },
  "Traditional Chinese": {
    promptName: "Traditional Chinese",
    htmlLang: "zh-Hant",
    direction: "ltr",
    scriptFamily: "cjk",
  },
  Japanese: {
    promptName: "Japanese",
    htmlLang: "ja",
    direction: "ltr",
    scriptFamily: "cjk",
  },
  Korean: {
    promptName: "Korean",
    htmlLang: "ko",
    direction: "ltr",
    scriptFamily: "cjk",
  },
  Czech: {
    promptName: "Czech / čeština",
    htmlLang: "cs",
    direction: "ltr",
    scriptFamily: "latin",
  },
  Hungarian: {
    promptName: "Hungarian / magyar",
    htmlLang: "hu",
    direction: "ltr",
    scriptFamily: "latin",
  },
}

const DEFAULT_METADATA: LanguageMetadata = {
  promptName: "English",
  direction: "ltr",
  scriptFamily: "latin",
}

/** Returns the facts for a language. An unknown language gets the default facts, with its own name as the prompt name. */
export function getLanguageMetadata(language: string): LanguageMetadata {
  return LANGUAGE_METADATA[language] ?? {
    ...DEFAULT_METADATA,
    promptName: language || DEFAULT_METADATA.promptName,
  }
}

/** Returns the language name to use when telling the model which language to write in. */
export function getLanguagePromptName(language: string): string {
  return getLanguageMetadata(language).promptName
}

/** Returns whether the language is written left to right or right to left. */
export function getTextDirection(language: string): TextDirection {
  return getLanguageMetadata(language).direction
}

/** Returns the code for the HTML lang attribute, or undefined if the language has none. */
export function getHtmlLang(language: string): string | undefined {
  return getLanguageMetadata(language).htmlLang
}

/** Tells whether two languages use the same group of writing systems, such as Latin or Chinese, Japanese and Korean. */
export function sameScriptFamily(a: string, b: string): boolean {
  return getLanguageMetadata(a).scriptFamily === getLanguageMetadata(b).scriptFamily
}
