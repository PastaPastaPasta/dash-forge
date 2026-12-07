//! The organizations this computer knows: `orgs.json` beside `config.toml`, public values
//! only. `dg org` writes it; every tool that reads an owner name reads it (an organization's
//! name is known only here, not on Platform).

use std::path::{Path, PathBuf};

use super::OrgRecord;

/// The file's name in the Forge config directory.
pub const FILE: &str = "orgs.json";

/// Every record in the file at `path`; none when it does not exist.
pub fn load(path: &Path) -> std::io::Result<Vec<OrgRecord>> {
    match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(e),
    }
}

/// The records `me` sees on `network`: those connected here, and those found through `me`; one
/// per organization, a connected one first.
pub fn visible(all: Vec<OrgRecord>, network: &str, me: Option<&str>) -> Vec<OrgRecord> {
    let mut out: Vec<OrgRecord> = all
        .into_iter()
        .filter(|r| r.network == network && (r.via.is_none() || r.via.as_deref() == me))
        .collect();
    out.sort_by_key(|r| r.via.is_some());
    let mut seen = std::collections::BTreeSet::new();
    out.retain(|r| seen.insert(r.org_id.clone()));
    out
}

/// The organizations `me` sees on `network` in this computer's `orgs.json` ([`visible`]); none
/// when it can't be read.
pub fn records_on(network: &str, me: Option<&str>) -> Vec<OrgRecord> {
    let all = path().and_then(|p| load(&p).ok()).unwrap_or_default();
    visible(all, network, me)
}

/// Whether any organization in this computer's `orgs.json`, on any network, is named `typed`
/// ([`crate::resolve::org_label_matches`]): a check that needs no connection.
pub fn names_any(typed: &str) -> bool {
    path()
        .and_then(|p| load(&p).ok())
        .unwrap_or_default()
        .iter()
        .any(|r| crate::resolve::org_label_matches(&r.label, typed))
}

fn path() -> Option<PathBuf> {
    crate::keystore::forge_config_dir().map(|d| d.join(FILE))
}
