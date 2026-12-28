// The pages of the last query, so SourceFilesBar can show which pages were cited.
let pages: { title: string; path: string }[] = []

export function lastQueryPages(): { title: string; path: string }[] {
  return pages
}

export function setLastQueryPages(next: { title: string; path: string }[]): void {
  pages = next
}
