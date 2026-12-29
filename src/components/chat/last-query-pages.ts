// The pages of the last query, so SourceFilesBar can show which pages were cited.
let pages: { title: string; path: string }[] = []

/** Returns the title and path of each page used by the last chat query. */
export function lastQueryPages(): { title: string; path: string }[] {
  return pages
}

/** Replaces the remembered list of pages with the pages of the newest query. */
export function setLastQueryPages(next: { title: string; path: string }[]): void {
  pages = next
}
