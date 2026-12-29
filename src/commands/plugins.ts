/**
 * Window-side calls for plugin storage in the Rust core: the app's plugin folder and the secrets
 * (credentials) that plugins need, which are kept in the operating system's credential store.
 */
import { invoke } from "./host"

export interface CredentialStatus {
  isSet: boolean
  updatedAt: string | null
}

/** Returns the app's plugin folder and creates its subfolders when they are missing (Rust command `plugin_data_dir`). */
export function getPluginDataDir(): Promise<string> {
  return invoke<string>("plugin_data_dir")
}

/** Tells whether a plugin secret is stored and when it last changed; the secret itself is never returned. */
export function getPluginCredentialStatus(pluginId: string, key: string): Promise<CredentialStatus> {
  return invoke<CredentialStatus>("plugin_credential_status", { pluginId, key })
}

/** Stores a plugin secret in the operating system's credential store (Rust command `plugin_credential_set`). */
export function setPluginCredential(
  pluginId: string,
  key: string,
  value: string,
): Promise<CredentialStatus> {
  return invoke<CredentialStatus>("plugin_credential_set", { pluginId, key, value })
}

/** Removes a plugin secret from the credential store (Rust command `plugin_credential_delete`). */
export function deletePluginCredential(pluginId: string, key: string): Promise<void> {
  return invoke<void>("plugin_credential_delete", { pluginId, key })
}

