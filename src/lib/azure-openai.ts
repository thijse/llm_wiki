/**
 * Helpers for Azure OpenAI addresses. Azure puts the model's deployment name and an API version
 * in the address, so the chat address must be built differently from other OpenAI-style services.
 */
export const AZURE_OPENAI_API_VERSION = "2024-10-21"

/** True when the address points to an Azure OpenAI host (`*.openai.azure.com`), with or without `https://`. */
export function isAzureOpenAiEndpoint(endpoint: string): boolean {
  const trimmed = endpoint.trim()
  if (!trimmed) return false
  try {
    const url = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`)
    return url.hostname.toLowerCase().endsWith(".openai.azure.com")
  } catch {
    return /(^|\/\/)[^/?#]+\.openai\.azure\.com(?::\d+)?(?:[/?#]|$)/i.test(trimmed)
  }
}

export interface AzureParsedEndpoint {
  resourceBase: string
  deployment: string
  apiVersion: string
}

/**
 * Parse an Azure resource URL the user may have pasted in any of the
 * common shapes (bare host, host + deployment path, full chat URL).
 * The deployment embedded in the path wins over `fallbackDeployment`.
 */
export function parseAzureOpenAiEndpoint(
  endpoint: string,
  fallbackDeployment: string,
  fallbackApiVersion: string,
): AzureParsedEndpoint | null {
  const trimmed = endpoint.trim()
  if (!isAzureOpenAiEndpoint(trimmed)) return null

  let apiVersion = (fallbackApiVersion.trim() || AZURE_OPENAI_API_VERSION)
  const qMatch = trimmed.match(/[?&]api-version=([^&]+)/i)
  if (qMatch) apiVersion = decodeURIComponent(qMatch[1])

  const withoutQuery = trimmed.split("?")[0].replace(/\/+$/, "")

  const withDeployment = withoutQuery.match(
    /^(https?:\/\/[^/]+\.openai\.azure\.com)\/openai\/deployments\/([^/]+)(?:\/chat\/completions)?$/i,
  )
  if (withDeployment) {
    return {
      resourceBase: withDeployment[1],
      deployment: decodeURIComponent(withDeployment[2]),
      apiVersion,
    }
  }

  const resourceOnly = withoutQuery.match(/^(https?:\/\/[^/]+\.openai\.azure\.com)(?:\/openai)?$/i)
  if (resourceOnly) {
    const deployment = fallbackDeployment.trim()
    if (!deployment) return null
    return {
      resourceBase: resourceOnly[1],
      deployment,
      apiVersion,
    }
  }

  return null
}

/**
 * Builds the full Azure chat completions address with deployment and API version. If the address
 * cannot be parsed, the deployment path is added to it as it is.
 */
export function buildAzureOpenAiUrl(
  endpoint: string,
  deployment: string,
  apiVersion: string,
): string {
  const parsed = parseAzureOpenAiEndpoint(endpoint, deployment, apiVersion)
  if (!parsed) {
    const trimmed = endpoint.replace(/\/+$/, "")
    const version = encodeURIComponent(apiVersion.trim() || AZURE_OPENAI_API_VERSION)
    const deploymentPath = `/openai/deployments/${encodeURIComponent(deployment)}/chat/completions`
    return `${trimmed}${deploymentPath}?api-version=${version}`
  }
  const version = encodeURIComponent(parsed.apiVersion)
  const dep = encodeURIComponent(parsed.deployment)
  return `${parsed.resourceBase}/openai/deployments/${dep}/chat/completions?api-version=${version}`
}
