//! The Tauri commands the window calls, grouped by topic: files, projects,
//! search, embeddings, file history and the command-line model tools.

pub mod claude_cli;
mod cli_resolver;
pub mod codex_cli;
pub mod ebook;
pub mod external_search;
pub mod extract_images;
pub mod file_history;
pub mod file_sync;
pub mod fs;
pub mod page_embedding;
pub mod project;
pub mod project_maintenance;
pub mod search;
pub mod search_methods;
pub mod vectorstore;
