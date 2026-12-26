export interface SchemaAddendumEntry {
  pluginId: string
  pluginName: string
  content: string
}

type AddendaProvider = () => Promise<SchemaAddendumEntry[]>

let provider: AddendaProvider | null = null

export function setSchemaAddendaProvider(next: AddendaProvider | null): void {
  provider = next
}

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

export async function loadCombinedSchema(baseSchema: string): Promise<string> {
  if (!provider) return baseSchema
  try {
    const addenda = await provider()
    return formatCombinedSchema(baseSchema, addenda)
  } catch {
    return baseSchema
  }
}
