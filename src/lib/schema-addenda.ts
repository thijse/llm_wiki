/**
 * Plugins can add their own rules to the wiki schema, the instructions that tell the model how pages
 * look. This file adds those plugin sections after the project's own `schema.md` text.
 */
export interface SchemaAddendumEntry {
  pluginId: string
  pluginName: string
  content: string
}

type AddendaProvider = () => Promise<SchemaAddendumEntry[]>

let provider: AddendaProvider | null = null

/** Sets the function that gives the plugins' schema sections, or removes it with null. */
export function setSchemaAddendaProvider(next: AddendaProvider | null): void {
  provider = next
}

/** Adds a headed section for each plugin with non-empty rules after the base schema. */
export function formatCombinedSchema(
  baseSchema: string,
  addenda: readonly SchemaAddendumEntry[],
): string {
  const valid = addenda.filter((a) => a.content.trim().length > 0)
  if (valid.length === 0) return baseSchema
  const sections = valid.map(
    (a) => `### Plugin Schema Addendum: ${a.pluginName} (${a.pluginId})\n\n${a.content.trim()}`,
  )
  const trimmedBase = baseSchema.trim()
  return trimmedBase
    ? `${trimmedBase}\n\n${sections.join("\n\n")}`
    : sections.join("\n\n")
}

/** The base schema with the plugin sections added; just the base schema when they cannot be loaded. */
export async function loadCombinedSchema(baseSchema: string): Promise<string> {
  if (!provider) return baseSchema
  try {
    const addenda = await provider()
    return formatCombinedSchema(baseSchema, addenda)
  } catch {
    return baseSchema
  }
}
