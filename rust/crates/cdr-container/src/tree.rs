//! Hierarchical archive tree.

use crate::entry::ArchiveEntry;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Nested view of archive paths.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ArchiveTree {
    /// Root node.
    pub root: TreeNode,
}

/// A directory or file node in the archive tree.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TreeNode {
    /// Path relative to archive root (`""` for root).
    pub path: String,
    /// Entry metadata when this node is a file.
    pub entry: Option<ArchiveEntry>,
    /// Child nodes keyed by name.
    pub children: BTreeMap<String, TreeNode>,
}

impl ArchiveTree {
    /// Build a tree from a flat entry list.
    pub fn from_entries(entries: &[ArchiveEntry]) -> Self {
        let mut root = TreeNode {
            path: String::new(),
            entry: None,
            children: BTreeMap::new(),
        };

        for entry in entries {
            if entry.is_dir {
                continue;
            }
            let mut node = &mut root;
            let mut accumulated = String::new();
            let parts: Vec<&str> = entry.path.split('/').filter(|p| !p.is_empty()).collect();
            for (index, part) in parts.iter().enumerate() {
                if !accumulated.is_empty() {
                    accumulated.push('/');
                }
                accumulated.push_str(part);
                let is_leaf = index + 1 == parts.len();
                node = node
                    .children
                    .entry((*part).to_owned())
                    .or_insert_with(|| TreeNode {
                        path: accumulated.clone(),
                        entry: None,
                        children: BTreeMap::new(),
                    });
                if is_leaf {
                    node.entry = Some(entry.clone());
                }
            }
        }

        Self { root }
    }

    /// Render a human-readable tree.
    pub fn render(&self) -> String {
        let mut lines = Vec::new();
        lines.push("Archive".to_owned());
        render_children(&self.root, "", &mut lines);
        lines.join("\n")
    }
}

fn render_children(node: &TreeNode, prefix: &str, lines: &mut Vec<String>) {
    let count = node.children.len();
    for (index, (name, child)) in node.children.iter().enumerate() {
        let last = index + 1 == count;
        let branch = if last { "└── " } else { "├── " };
        let child_prefix = if last { "    " } else { "│   " };
        if let Some(entry) = &child.entry {
            lines.push(format!(
                "{prefix}{branch}{name}  [{kind}]  ({size} bytes)",
                kind = entry.kind,
                size = entry.size
            ));
        } else {
            lines.push(format!("{prefix}{branch}{name}/"));
            render_children(child, &format!("{prefix}{child_prefix}"), lines);
        }
    }
}
