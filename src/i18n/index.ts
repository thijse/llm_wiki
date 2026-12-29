/**
 * Sets up the translations of the app's text in English, Italian, Chinese and Russian.
 * The first language follows the computer's language, and English is used for any missing text. When the language changes, the page's language tag is updated too.
 */
import i18n from "i18next"
import { initReactI18next } from "react-i18next"
import en from "./en.json"
import it from "./it.json"
import zh from "./zh.json"
import ru from "./ru.json"
import { detectSystemLanguage, normalizeUiLanguage } from "./language"

i18n.use(initReactI18next).init({
  resources: {
    en: { translation: en },
    it: { translation: it },
    zh: { translation: zh },
    ru: { translation: ru },
  },
  // First launch follows the OS / browser language (Chinese systems start in
  // Chinese); an explicit choice saved from Settings overrides this later.
  lng: detectSystemLanguage(),
  fallbackLng: "en",
  interpolation: { escapeValue: false },
})

i18n.on("languageChanged", (lng) => {
  if (typeof document !== "undefined") {
    document.documentElement.lang = normalizeUiLanguage(lng) ?? "en"
  }
})

export default i18n
