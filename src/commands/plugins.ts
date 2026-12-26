import { invoke } from "./host"

export interface CredentialStatus {
  isSet: boolean
  updatedAt: string | null
}

export function getPluginDataDir(): Promise<string> {
  return invoke<string>("plugin_data_dir")
}

export function getPluginCredentialStatus(pluginId: string, key: string): Promise<CredentialStatus> {
  return invoke<CredentialStatus>("plugin_credential_status", { pluginId, key })
}

export function setPluginCredential(
  pluginId: string,
  key: string,
  value: string,
): Promise<CredentialStatus> {
  return invoke<CredentialStatus>("plugin_credential_set", { pluginId, key, value })
}

export function deletePluginCredential(pluginId: string, key: string): Promise<void> {
  return invoke<void>("plugin_credential_delete", { pluginId, key })
}

