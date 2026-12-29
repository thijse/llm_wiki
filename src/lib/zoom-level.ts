/**
 * The limits and step size for the app's zoom setting, and helpers that keep a zoom value inside them.
 */
export const DEFAULT_ZOOM_LEVEL = 1
export const MIN_ZOOM_LEVEL = 0.5
export const MAX_ZOOM_LEVEL = 3
export const ZOOM_STEP = 0.05
export const BASE_FONT_SIZE_PX = 16

/**
 * Clamp the zoom level between the configured minimum and maximum.
 */
export function clampZoomLevel(v: number): number {
  return Math.min(MAX_ZOOM_LEVEL, Math.max(MIN_ZOOM_LEVEL, v))
}

/** Rounds a zoom level to two decimals, so repeated steps do not build up tiny rounding errors. */
export function roundZoomLevel(v: number): number {
  return Math.round(v * 100) / 100
}
