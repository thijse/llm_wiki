import { create } from "zustand"
import { DEFAULT_ZOOM_LEVEL, clampZoomLevel } from "@/lib/zoom-level"

export {
  BASE_FONT_SIZE_PX,
  DEFAULT_ZOOM_LEVEL,
  MAX_ZOOM_LEVEL,
  MIN_ZOOM_LEVEL,
  ZOOM_STEP,
  clampZoomLevel,
  roundZoomLevel,
} from "@/lib/zoom-level"

export interface ZoomState {
  /** Current zoom level as a decimal (1 = 100%) */
  level: number
  setLevel: (level: number) => void
}

export const useZoomStore = create<ZoomState>((set) => ({
  level: DEFAULT_ZOOM_LEVEL,
  setLevel: (level: number) => set({ level: clampZoomLevel(level) }),
}))
