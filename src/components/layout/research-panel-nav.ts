/**
 * Rules for when the research panel is shown. The chat, skills and settings views fill the whole window,
 * so the panel is hidden there; opening it from one of those views switches back to the wiki view.
 */
import type { WikiState } from "@/stores/wiki-store"

/** Tells whether the view fills the whole window (chat, skills or settings). */
export function isStandaloneView(view: WikiState["activeView"]): boolean {
  return view === "chat" || view === "skills" || view === "settings"
}

/** The research panel is visible when it is switched on and the current view leaves room for it. */
export function isResearchPanelVisible(
  activeView: WikiState["activeView"],
  researchPanelOpen: boolean,
): boolean {
  return researchPanelOpen && !isStandaloneView(activeView)
}

/** Returns the view and panel state after the user presses the research button. */
export function nextResearchPanelNavState(
  activeView: WikiState["activeView"],
  researchPanelOpen: boolean,
): { activeView: WikiState["activeView"]; researchPanelOpen: boolean } {
  if (isStandaloneView(activeView)) {
    return { activeView: "wiki", researchPanelOpen: true }
  }
  return { activeView, researchPanelOpen: !researchPanelOpen }
}
