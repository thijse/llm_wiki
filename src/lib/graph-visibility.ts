/** Decides which pages and links the graph view hides, based on the page types the user switched off. */

/** True when the page has a type and the user hid that type. */
export function shouldHideNodeType(
  nodeType: string | undefined,
  hiddenTypes: ReadonlySet<string>,
): boolean {
  return nodeType !== undefined && hiddenTypes.has(nodeType)
}

/** True when either end of a link is a page of a hidden type. */
export function shouldHideEdgeByNodeTypes(
  sourceType: string | undefined,
  targetType: string | undefined,
  hiddenTypes: ReadonlySet<string>,
): boolean {
  return shouldHideNodeType(sourceType, hiddenTypes) || shouldHideNodeType(targetType, hiddenTypes)
}
