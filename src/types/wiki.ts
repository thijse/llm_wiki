/**
 * Basic data types shared across the app: an open wiki project, an entry in the project's file tree,
 * and a wiki page with its text and front matter (the settings block at the top of a Markdown file).
 */
export interface WikiProject {
  /** Stable UUID, persisted inside the project at .llm-wiki/project.json.
   *  Survives the user moving or renaming the project folder. */
  id: string
  name: string
  path: string
}

export interface FileNode {
  name: string
  path: string
  is_dir: boolean
  children?: FileNode[]
}

export interface WikiPage {
  path: string
  content: string
  frontmatter: Record<string, unknown>
}
