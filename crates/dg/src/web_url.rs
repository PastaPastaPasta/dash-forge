//! A repository's web address, pasted where `owner/name` goes: `dg repo clone <link>`.

use forge_core::network::Network;

/// The web app and the plain-git gateway of each network that has them.
const HOSTS: [(&str, Network); 4] = [
    ("forge.dashhq.org", Network::Mainnet),
    ("git-forge.dashhq.org", Network::Mainnet),
    ("testnet-forge.dashhq.org", Network::Testnet),
    ("testnet-git-forge.dashhq.org", Network::Testnet),
];

/// First path segments that are the web app's own pages, never an owner
/// (`RESERVED_SEGMENTS` in `forge-web/lib/short-url.ts`).
const APP_PAGES: [&str; 32] = [
    ".well-known",
    "_next",
    "404",
    "api",
    "connect",
    "docs",
    "explore",
    "favicon.ico",
    "gh",
    "github.com",
    "icons",
    "index",
    "ipfs",
    "ipns",
    "licenses",
    "login",
    "manifest.webmanifest",
    "mirror",
    "networks",
    "new",
    "notifications",
    "notify-sw.js",
    "og.png",
    "org",
    "private",
    "repo",
    "robots.txt",
    "settings",
    "start",
    "third-party-licenses.txt",
    "u",
    "wasm-sdk-licenses.txt",
];

/// The repository a web address names.
#[derive(Debug, PartialEq, Eq)]
pub struct WebRepo {
    /// `owner/name`, as `dg` takes it.
    pub repo: String,
    /// The network its site shows.
    pub network: Network,
}

/// What a repository argument is, as a web address.
#[derive(Debug, PartialEq, Eq)]
pub enum Link {
    /// Not a web address.
    No,
    /// A page of a Forge repository.
    Repo(WebRepo),
    /// A Forge page that names no repository.
    NoRepo,
    /// Another site.
    Elsewhere,
}

/// Read `arg` as a web address: `https://forge.dashhq.org/alice/project` and every page under
/// it, the `/repo/?owner=…&name=…` form, and the gateway's `….git`. The scheme may be missing,
/// as some address bars copy it.
pub fn read(arg: &str) -> Link {
    let arg = arg.trim();
    let has_scheme = arg.starts_with("https://") || arg.starts_with("http://");
    let host = arg.split('/').next().unwrap_or_default();
    let url = if has_scheme {
        arg.to_string()
    } else if HOSTS.iter().any(|(h, _)| host.eq_ignore_ascii_case(h)) {
        format!("https://{arg}")
    } else {
        return Link::No;
    };
    let Ok(url) = reqwest::Url::parse(&url) else {
        return Link::Elsewhere;
    };
    let Some((_, network)) = HOSTS.iter().find(|(h, _)| url.host_str() == Some(h)) else {
        return Link::Elsewhere;
    };
    match owner_and_name(&url) {
        Some((owner, name)) => Link::Repo(WebRepo {
            repo: format!("{owner}/{name}"),
            network: network.clone(),
        }),
        None => Link::NoRepo,
    }
}

fn owner_and_name(url: &reqwest::Url) -> Option<(String, String)> {
    let segments: Vec<String> = url
        .path_segments()?
        .filter(|s| !s.is_empty())
        .map(decode)
        .collect::<Option<_>>()?;
    let (owner, name) = if segments.first().is_some_and(|s| s == "repo") {
        let param = |key: &str| {
            url.query_pairs()
                .find(|(k, _)| k == key)
                .map(|(_, v)| v.into_owned())
        };
        (param("owner")?, param("name")?)
    } else {
        let [owner, name, ..] = segments.as_slice() else {
            return None;
        };
        if APP_PAGES.contains(&owner.to_ascii_lowercase().as_str()) {
            return None;
        }
        (owner.clone(), name.clone())
    };
    let name = name.strip_suffix(".git").unwrap_or(&name).to_string();
    let usable = |s: &str| !s.is_empty() && !s.contains('/');
    (usable(&owner) && usable(&name)).then_some((owner, name))
}

/// A path segment, percent-decoded (through the URL parser's own form decoding, where a literal
/// `+` stays one).
fn decode(segment: &str) -> Option<String> {
    let query = format!("s={}", segment.replace('+', "%2B").replace('&', "%26"));
    let mut url = reqwest::Url::parse("https://x.invalid/").ok()?;
    url.set_query(Some(&query));
    let value = url.query_pairs().next()?.1.into_owned();
    Some(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "8KQPeKn1ZN7qD5hnDzP3xHDYSgTKxKupFCc87hWSrfaH";

    fn repo(link: &str) -> (String, Network) {
        match read(link) {
            Link::Repo(r) => (r.repo, r.network),
            other => panic!("{link}: {other:?}"),
        }
    }

    #[test]
    fn every_page_of_a_repository_names_it_and_its_network() {
        for link in [
            "https://forge.dashhq.org/stuff05/predictsol",
            "https://forge.dashhq.org/stuff05/predictsol/",
            " https://forge.dashhq.org/stuff05/predictsol?repo=F6Ng8J ",
            "https://forge.dashhq.org/stuff05/predictsol/blob/HEAD/src/a%20b.rs#L12",
            "https://forge.dashhq.org/stuff05/predictsol/pull/5/files",
            "https://forge.dashhq.org/repo/?owner=stuff05&name=predictsol&repo=F6Ng8J",
            "https://forge.dashhq.org/repo/tree/?owner=stuff05&name=predictsol&path=src",
            "https://git-forge.dashhq.org/stuff05/predictsol.git",
            "http://FORGE.dashhq.org/stuff05/predictsol",
            "forge.dashhq.org/stuff05/predictsol",
        ] {
            assert_eq!(
                repo(link),
                ("stuff05/predictsol".into(), Network::Mainnet),
                "{link}"
            );
        }
        for link in [
            format!("https://testnet-forge.dashhq.org/{ID}/w18-journey"),
            format!("https://testnet-git-forge.dashhq.org/{ID}/w18-journey.git"),
        ] {
            assert_eq!(
                repo(&link),
                (format!("{ID}/w18-journey"), Network::Testnet),
                "{link}"
            );
        }
    }

    #[test]
    fn other_pages_other_sites_and_plain_references_are_told_apart() {
        for page in [
            "https://forge.dashhq.org/",
            "https://forge.dashhq.org/explore/",
            "https://forge.dashhq.org/docs/quick-start",
            "https://forge.dashhq.org/alice",
            "https://forge.dashhq.org/repo/?owner=alice&repo=F6Ng8J",
            "https://forge.dashhq.org/alice/%2E%2E%2Fx",
        ] {
            assert_eq!(read(page), Link::NoRepo, "{page}");
        }
        for site in [
            "https://github.com/dashpay/dash",
            "https://forge.dashhq.org.evil.example/alice/project",
            "https://forge.dashhq.org@evil.example/alice/project",
        ] {
            assert_eq!(read(site), Link::Elsewhere, "{site}");
        }
        for plain in ["alice/project", "alice.dash/project", ID, "project", ""] {
            assert_eq!(read(plain), Link::No, "{plain}");
        }
    }

    /// The web app's list of its own pages and this one are the same.
    #[test]
    fn the_app_pages_are_the_web_apps() {
        let source = include_str!("../../../forge-web/lib/short-url.ts");
        let list = source
            .split_once("RESERVED_SEGMENTS: readonly string[] = [")
            .and_then(|(_, rest)| rest.split_once("\n]"))
            .map(|(list, _)| list)
            .unwrap();
        let web: Vec<&str> = list
            .lines()
            .filter_map(|l| l.trim().strip_prefix('\'')?.strip_suffix("',"))
            .collect();
        assert_eq!(web, APP_PAGES);
    }
}
