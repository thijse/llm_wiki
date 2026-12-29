/** Small helpers shared by the user interface components. */
import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"

/** Joins CSS class names, skipping empty ones; when two Tailwind classes clash, the later one wins. */
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}
