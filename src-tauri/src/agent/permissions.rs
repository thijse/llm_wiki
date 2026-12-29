//! The list of things an agent turn is allowed to do, such as searching the
//! wiki, using the network or writing pages. Tools ask the policy before they
//! act and get an error when their capability is not allowed.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
pub enum AgentCapability {
    ReadProject,
    ReadSource,
    SearchWiki,
    SearchWeb,
    SearchAnyTxt,
    WriteWiki,
    RunDeepResearch,
    Network,
    Process,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PermissionPolicy {
    allowed: Vec<AgentCapability>,
}

impl PermissionPolicy {
    /// The default policy for agent turns. It allows everything except deep research.
    pub fn api_default() -> Self {
        Self {
            allowed: vec![
                AgentCapability::ReadProject,
                AgentCapability::ReadSource,
                AgentCapability::SearchWiki,
                AgentCapability::SearchWeb,
                AgentCapability::SearchAnyTxt,
                AgentCapability::WriteWiki,
                AgentCapability::Network,
                // Process remains inert unless AgentChatRequest carries a
                // separately approved exact shell command. Do not populate that
                // approval list from model output or persisted conversation data.
                AgentCapability::Process,
            ],
        }
    }

    /// Returns true when the policy contains the capability.
    pub fn allows(&self, capability: AgentCapability) -> bool {
        self.allowed.contains(&capability)
    }

    /// Returns an error naming the capability when the policy does not allow it.
    pub fn require(&self, capability: AgentCapability) -> Result<(), String> {
        if self.allows(capability) {
            Ok(())
        } else {
            Err(format!("Agent capability '{capability:?}' is not allowed"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn api_default_allows_read_network_and_sandboxed_wiki_writes() {
        let policy = PermissionPolicy::api_default();
        assert!(policy.allows(AgentCapability::SearchWiki));
        assert!(policy.allows(AgentCapability::Network));
        assert!(policy.allows(AgentCapability::WriteWiki));
        assert!(policy.allows(AgentCapability::Process));
    }
}
