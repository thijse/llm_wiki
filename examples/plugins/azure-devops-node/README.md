# Azure DevOps Work Items Connector (Node Plugin)

Reads work items from Azure DevOps (with an organization URL, project name and a read-only token) or from an export folder, and writes one source file per work item to `raw/sources/work-items/`, plus a snapshot of all open items. Work items are kept in the plugin's staging cache, so state changes build up a history, and the **Re-render from cache** command rebuilds the files without contacting Azure DevOps.

## Filtering work items

With **Filter items with AI** on, each work item goes through the host's triage step with this plugin's prompt (editable under Settings). Items worth a page are submitted with a short "In short" block on top; small tasks become one line in the weekly digest; test items and empty items are left out. An item is judged again when its state changes or it gets new child items. Items left out by the filter still exist in Azure DevOps, so their earlier files are not removed. The open-items snapshot is always written.
