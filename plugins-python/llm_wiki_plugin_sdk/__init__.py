"""LLM Wiki plugin SDK for Python, with the same names as the TypeScript and C# SDKs.

Names follow Python style: ``readCommonConnectorConfig`` in TypeScript and
``ConnectorHelpers.ReadCommonConnectorConfig`` in C# is ``read_common_connector_config`` here.
Standard library only, so a plugin can copy this folder next to its worker.py.
"""

from .commented_json import (
    ExtractedJsonComments,
    ensure_comment_header_on_raw_json,
    extract_json_comments,
    format_comment_block,
    parse_commented_json,
    strip_json_comments,
    stringify_commented_json,
)
from .connector_helpers import (
    discover_folders_matching,
    normalize_folder_entries,
    parse_source_submit_counts,
    read_common_connector_config,
    read_configured_folders,
    require_configured_folder,
    require_configured_folders,
    split_csv_list,
    submit_connector_batch,
)
from .plugin_models import (
    CommonConnectorConfig,
    PluginAttachmentResult,
    PluginChange,
    PluginChangeReceipt,
    PluginCommandOutput,
    PluginConfigurationError,
    PluginFolderEntry,
    PluginHealthStatus,
    PluginManagedFile,
    PluginMediaWriteResult,
    PluginModelResult,
    PluginIndexEntry,
    PluginPageRead,
    PluginRecentChange,
    PluginSourceBatchRequest,
    PluginSourceBatchResult,
    PluginSourceReceipt,
    PluginSourceRecord,
    PluginStagingItem,
    PluginTriageCandidate,
    PluginTriageDecision,
    PluginTriageRequest,
    PluginTriageVerdict,
)
from .plugin_run_context import PluginRunContext
from .plugin_worker_host import (
    PluginCancelledError,
    PluginDefinition,
    PluginWorkerHost,
    define_plugin,
    start_plugin_worker,
)
from .wiki_text_helpers import (
    content_version_hex,
    slugify,
    strip_owned_section_markers,
    upsert_header_owned_section,
    upsert_owned_section,
)

__all__ = [name for name in dir() if not name.startswith("_")]
