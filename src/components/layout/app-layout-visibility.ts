/**
 * Decides which side panels the main window shows for the current view.
 */
import type { WikiState } from "@/stores/wiki-store"
import { isStandaloneView } from "./research-panel-nav"

/** Full-screen views hide both side panels. Other views show the left panel, and the right panel only when research is open. */
export function getAppLayoutVisibility(
  activeView: WikiState["activeView"],
  researchPanelOpen: boolean,
): { showLeftPanel: boolean; hasRightPanel: boolean } {
  const isStandalone = isStandaloneView(activeView)
  return {
    showLeftPanel: !isStandalone,
    hasRightPanel: !isStandalone && researchPanelOpen,
  }
}
