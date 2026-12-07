//! Job artifacts (`actions/upload-artifact`) from act's artifact server, turned into files `dg ci
//! report --artifact` uploads to the owner's storage and records on the job's check run.
//!
//! act's server (`--artifact-server-path <dir>`) keeps what jobs upload as
//! `<dir>/<run id>/<artifact name>/…`:
//!
//! * **upload-artifact v4** sends one zip: `<name>/<name>.zip`, passed on as it is.
//! * **v3** sends each file (gzipped ones end in `.gz__`): they are put in one zip, `<name>.zip`,
//!   the gzipped ones inflated, as GitHub serves a v3 artifact.
//!
//! The server does not say which job uploaded what, so each job's log is read for
//! upload-artifact's `Artifact <name> has been successfully uploaded!`. An artifact no log names
//! (a log cut at its cap) goes on every job of that workflow file, so none is lost. Nothing in
//! the server's directory is followed through a symlink, and a gzip is inflated only up to
//! [`MAX_ARTIFACT_BYTES`].

use std::collections::BTreeMap;
use std::io::Read as _;
use std::path::{Path, PathBuf};

use anyhow::{bail, Context as _, Result};

/// The largest artifact uploaded; a larger one is left out (and said so in the job's summary).
pub const MAX_ARTIFACT_BYTES: u64 = 256 * 1024 * 1024;

/// Maximum cumulative bytes across all artifacts collected in one workflow run.
pub const MAX_TOTAL_ARTIFACT_BYTES: u64 = 512 * 1024 * 1024;

/// The most artifacts one job's report carries (`dg ci report` takes 10).
pub const MAX_PER_JOB: usize = 10;

/// Maximum artifacts collected across all jobs of one workflow run before packing stops.
/// Individual jobs still enforce [`MAX_PER_JOB`] when attributing artifacts to each check run.
pub const MAX_PER_WORKFLOW: usize = 100;

/// Maximum files inside one artifact (v3 directory tree or v4 zip central directory).
const MAX_FILES_PER_ARTIFACT: usize = 10_000;

/// Maximum per-artifact skipped reasons kept in [`Collected::skipped`] before summarizing.
const MAX_SKIPPED_NOTES: usize = 20;

/// Fixed streaming buffer size when zipping v3 artifacts (avoids reading whole files into RAM).
const STREAM_BUF_BYTES: usize = 64 * 1024;

/// An artifact ready to report.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Artifact {
    /// The name the job gave it.
    pub name: String,
    /// `<name>.zip`, to upload.
    pub zip: PathBuf,
}

/// What [`collect`] found: the artifacts, and why others were left out.
#[derive(Debug, Default)]
pub struct Collected {
    pub artifacts: Vec<Artifact>,
    pub skipped: Vec<String>,
}

/// A file name for `name`: letters, digits, `.`, `_` and `-` kept, anything else `_`, at most
/// 100 characters, never empty or a dot name.
pub fn file_name(name: &str) -> String {
    let s: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || "._-".contains(c) {
                c
            } else {
                '_'
            }
        })
        .take(100)
        .collect();
    if s.is_empty() || s.chars().all(|c| c == '.') {
        "artifact".into()
    } else {
        s
    }
}

/// The regular files under `dir` (not through symlinks), with their paths relative to it,
/// sorted. Stops with an error if more than `max_files` regular files are found.
fn files_under(dir: &Path, max_files: usize) -> Result<Vec<(String, PathBuf)>> {
    let mut out = Vec::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        for e in std::fs::read_dir(&d)? {
            let e = e?;
            let t = e.file_type()?;
            if t.is_dir() {
                stack.push(e.path());
            } else if t.is_file() {
                if out.len() >= max_files {
                    bail!("too many files (more than {max_files})");
                }
                let rel = e
                    .path()
                    .strip_prefix(dir)?
                    .to_string_lossy()
                    .replace('\\', "/");
                out.push((rel, e.path()));
            }
        }
    }
    out.sort();
    Ok(out)
}

/// Whether `name` is a safe relative zip entry path: no `..` traversal segment, no leading `/`,
/// no backslash (`\`), no Windows drive prefix (`C:`), and no NUL or control characters.
pub(crate) fn is_safe_zip_entry_name(name: &str) -> bool {
    if name.is_empty()
        || name.starts_with('/')
        || name.contains('\\')
        || name.contains('\0')
        || name.chars().any(char::is_control)
    {
        return false;
    }
    let b = name.as_bytes();
    if b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
        return false;
    }
    let trimmed = name.trim_end_matches('/');
    if trimmed.is_empty() {
        return false;
    }
    !trimmed.split('/').any(|seg| seg.is_empty() || seg == "..")
}

/// The directories directly under `dir` (not symlinks to one), sorted.
fn subdirs(dir: &Path) -> Result<Vec<PathBuf>> {
    let mut out: Vec<PathBuf> = std::fs::read_dir(dir)?
        .filter_map(Result::ok)
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .map(|e| e.path())
        .collect();
    out.sort();
    Ok(out)
}

/// Collect up to [`MAX_PER_JOB`] artifacts (and at most [`MAX_TOTAL_ARTIFACT_BYTES`] cumulative
/// Collect every artifact (up to [`MAX_PER_WORKFLOW`] total and [`MAX_TOTAL_ARTIFACT_BYTES`]
/// bytes) under act's server directory `dir` into `out`.
pub fn collect(dir: &Path, out: &Path) -> Result<Collected> {
    collect_with_limits(
        dir,
        out,
        MAX_PER_WORKFLOW,
        MAX_ARTIFACT_BYTES,
        MAX_TOTAL_ARTIFACT_BYTES,
    )
}

fn collect_with_limits(
    dir: &Path,
    out: &Path,
    max_artifacts: usize,
    max_artifact_bytes: u64,
    max_total_bytes: u64,
) -> Result<Collected> {
    let mut found = Collected::default();
    if !dir.is_dir() {
        return Ok(found);
    }
    std::fs::create_dir_all(out)?;
    let mut seen = 0usize;
    let mut cumulative_bytes = 0u64;
    let mut over_count = 0usize;
    let mut extra_skipped = 0usize;
    for run in subdirs(dir)? {
        for adir in subdirs(&run)? {
            // Enforce artifact count cap BEFORE inspecting, reading, or zipping files.
            if found.artifacts.len() >= max_artifacts {
                over_count += 1;
                continue;
            }
            let name = adir
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            let remaining = max_total_bytes.saturating_sub(cumulative_bytes);
            if remaining == 0 {
                record_skip(
                    &mut found.skipped,
                    &mut extra_skipped,
                    format!("{name} (exceeds cumulative artifact size limit)"),
                );
                continue;
            }
            // A directory of its own per artifact: two names that make the same file name
            // (`a b`, `a_b`) never share, or clobber, one zip.
            let own = out.join(seen.to_string());
            seen += 1;
            std::fs::create_dir_all(&own)?;
            let zip = own.join(format!("{}.zip", file_name(&name)));
            match pack(&adir, &name, &zip, max_artifact_bytes, remaining) {
                Ok(used) => {
                    cumulative_bytes = cumulative_bytes.saturating_add(used);
                    found.artifacts.push(Artifact { name, zip });
                }
                Err(e) => {
                    let _ = std::fs::remove_dir_all(&own);
                    // The reason goes into a public summary: say why, never where on this host.
                    eprintln!("forge-runner: artifact {name} left out: {e:#}");
                    record_skip(
                        &mut found.skipped,
                        &mut extra_skipped,
                        format!("{} ({})", name, e.root_cause()),
                    );
                }
            }
        }
    }
    if over_count > 0 {
        found.skipped.push(format!(
            "{over_count} more artifact(s) not collected (limit of {max_artifacts} reached)"
        ));
    }
    if extra_skipped > 0 {
        found
            .skipped
            .push(format!("{extra_skipped} more artifact(s) left out"));
    }
    Ok(found)
}

fn record_skip(skipped: &mut Vec<String>, extra: &mut usize, note: String) {
    if skipped.len() < MAX_SKIPPED_NOTES {
        skipped.push(note);
    } else {
        *extra += 1;
    }
}

/// Make `zip` from one artifact directory: v4's single `<name>.zip` (after inspecting its central
/// directory) as it is, else v3's files streamed through a fixed buffer. Returns the bytes
/// charged against the cumulative limit.
fn pack(
    adir: &Path,
    name: &str,
    zip: &Path,
    max_artifact_bytes: u64,
    remaining_total: u64,
) -> Result<u64> {
    let files = files_under(adir, MAX_FILES_PER_ARTIFACT)?;
    if let [(rel, path)] = files.as_slice() {
        if *rel == format!("{name}.zip") {
            let meta = std::fs::symlink_metadata(path)?;
            if !meta.file_type().is_file() {
                bail!("not a regular file");
            }
            let len = meta.len();
            if len > max_artifact_bytes {
                bail!("larger than {} MiB", max_artifact_bytes >> 20);
            }
            if len > remaining_total {
                bail!("exceeds cumulative artifact size limit");
            }
            if !zip_is_finished(path, len)? {
                bail!("its upload did not finish");
            }
            let uncompressed = validate_v4_zip(path, max_artifact_bytes, remaining_total)?;
            std::fs::copy(path, zip)?;
            return Ok(len.max(uncompressed));
        }
    }
    if files.is_empty() {
        bail!("no files");
    }
    let f = std::fs::File::create(zip).context("creating its zip")?;
    let mut w = zip::ZipWriter::new(f);
    let opts = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated)
        .large_file(true);
    let mut total = 0u64;
    let mut buf = vec![0u8; STREAM_BUF_BYTES];
    let result: Result<()> = (|| {
        for (rel, path) in files {
            let entry = rel.strip_suffix(".gz__").unwrap_or(&rel);
            if !is_safe_zip_entry_name(entry) {
                bail!("unsafe artifact entry path");
            }
            if !std::fs::symlink_metadata(&path)?.file_type().is_file() {
                bail!("not a regular file");
            }
            w.start_file(entry, opts)?;
            let mut file = std::fs::File::open(&path)?;
            if rel.ends_with(".gz__") {
                let mut z = flate2::read::GzDecoder::new(file);
                stream_bounded(
                    &mut z,
                    &mut w,
                    &mut buf,
                    &mut total,
                    max_artifact_bytes,
                    remaining_total,
                )?;
            } else {
                stream_bounded(
                    &mut file,
                    &mut w,
                    &mut buf,
                    &mut total,
                    max_artifact_bytes,
                    remaining_total,
                )?;
            }
        }
        w.finish()?;
        Ok(())
    })();
    if let Err(e) = result {
        let _ = std::fs::remove_file(zip);
        return Err(e);
    }
    let zip_len = std::fs::metadata(zip).map_or(0, |m| m.len());
    if zip_len > max_artifact_bytes {
        let _ = std::fs::remove_file(zip);
        bail!("larger than {} MiB", max_artifact_bytes >> 20);
    }
    if zip_len > remaining_total {
        let _ = std::fs::remove_file(zip);
        bail!("exceeds cumulative artifact size limit");
    }
    Ok(total.max(zip_len))
}

/// Stream from `reader` into `writer` using fixed buffer `buf`, failing as soon as `total` would
/// exceed `max_artifact_bytes` or `remaining_total`.
fn stream_bounded(
    reader: &mut impl std::io::Read,
    writer: &mut impl std::io::Write,
    buf: &mut [u8],
    total: &mut u64,
    max_artifact_bytes: u64,
    remaining_total: u64,
) -> Result<()> {
    loop {
        let n = reader.read(buf)?;
        if n == 0 {
            return Ok(());
        }
        let next = total.saturating_add(n as u64);
        if next > max_artifact_bytes {
            bail!("larger than {} MiB", max_artifact_bytes >> 20);
        }
        if next > remaining_total {
            bail!("exceeds cumulative artifact size limit");
        }
        writer.write_all(&buf[..n])?;
        *total = next;
    }
}

/// Inspect a v4 zip's central directory (without decompressing file payloads): reject zip-slip
/// paths (`..`, leading `/`, `\`, drive prefixes, control chars), symlinks, special Unix files,
/// overlapping entries, excessive entry counts, and declared uncompressed sizes exceeding limits.
fn validate_v4_zip(path: &Path, max_artifact_bytes: u64, remaining_total: u64) -> Result<u64> {
    let file = std::fs::File::open(path)?;
    let mut archive = zip::ZipArchive::new(file).map_err(|_| anyhow::anyhow!("not a valid zip"))?;
    if archive.has_duplicate_names() {
        bail!("zip contains duplicate entry names");
    }
    if archive.has_overlapping_entries().unwrap_or(false) {
        bail!("zip has overlapping entries");
    }
    let meta = archive.metadata();
    if meta.len() > MAX_FILES_PER_ARTIFACT {
        bail!("too many zip entries (more than {MAX_FILES_PER_ARTIFACT})");
    }
    let mut total_uncompressed = 0u64;
    for (i, raw_name) in archive.file_names_raw().enumerate() {
        let raw_lossy = String::from_utf8_lossy(raw_name);
        if !is_safe_zip_entry_name(&raw_lossy) {
            bail!("zip contains an unsafe path");
        }
        let entry = meta
            .entry(i)
            .map_err(|_| anyhow::anyhow!("invalid zip entry"))?;
        let name = entry
            .name()
            .map_err(|_| anyhow::anyhow!("invalid zip entry name"))?;
        if !is_safe_zip_entry_name(&name) {
            bail!("zip contains an unsafe path");
        }
        // Check both zip's own symlink detection and raw Unix S_IFMT bits in external_attributes
        // (catches symlinks even if `version_made_by` OS byte was spoofed).
        let ext_ftype = (entry.external_attributes() >> 16) & 0o170_000;
        if entry.is_symlink() || ext_ftype == 0o120_000 {
            bail!("zip contains a symlink");
        }
        if let Some(mode) = entry.unix_mode() {
            let ftype = mode & 0o170_000;
            if ftype != 0 && ftype != 0o100_000 && ftype != 0o040_000 {
                bail!("zip contains a special file");
            }
        }
        total_uncompressed = total_uncompressed.saturating_add(entry.size());
        if total_uncompressed > max_artifact_bytes {
            bail!("larger than {} MiB", max_artifact_bytes >> 20);
        }
        if total_uncompressed > remaining_total {
            bail!("exceeds cumulative artifact size limit");
        }
    }
    Ok(total_uncompressed)
}

/// Whether a v4 upload's zip is whole: act creates it when the upload starts and appends to it,
/// so a job that died midway leaves one without its end-of-central-directory record (the
/// signature `PK\x05\x06` within the last 22 + 65535 bytes).
fn zip_is_finished(path: &Path, len: u64) -> Result<bool> {
    use std::io::{Seek as _, SeekFrom};
    if len < 22 {
        return Ok(false);
    }
    let tail = len.min(22 + 65_535);
    let mut f = std::fs::File::open(path)?;
    f.seek(SeekFrom::Start(len - tail))?;
    let mut buf = Vec::with_capacity(usize::try_from(tail).unwrap_or(0));
    f.take(tail).read_to_end(&mut buf)?;
    Ok(buf.windows(4).any(|w| w == b"PK\x05\x06"))
}

/// The artifact names a job's log says it uploaded.
pub fn uploaded_by(log: &str) -> Vec<String> {
    const HEAD: &str = "Artifact ";
    const TAIL: &str = " has been successfully uploaded!";
    let mut names: Vec<String> = log
        .lines()
        .filter_map(|l| {
            let at = l.find(HEAD)?;
            let rest = &l[at + HEAD.len()..];
            rest.find(TAIL).map(|end| rest[..end].to_string())
        })
        .collect();
    names.sort();
    names.dedup();
    names
}

/// Which artifacts go on which job's report: those its log names first, then those no job's log
/// names, which go on every job (`logs` is job id → log).
pub fn assign<'a>(
    artifacts: &'a [Artifact],
    logs: &BTreeMap<String, String>,
    jobs: &[&str],
) -> BTreeMap<String, Vec<&'a Artifact>> {
    let claimed: BTreeMap<&str, Vec<String>> = jobs
        .iter()
        .map(|j| (*j, uploaded_by(logs.get(*j).map_or("", String::as_str))))
        .collect();
    let orphan = |a: &Artifact| !claimed.values().any(|names| names.contains(&a.name));
    jobs.iter()
        .map(|j| {
            let own = artifacts.iter().filter(|a| claimed[j].contains(&a.name));
            let mine = own.chain(artifacts.iter().filter(|a| orphan(a))).collect();
            ((*j).to_string(), mine)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write as _;

    fn gz(bytes: &[u8]) -> Vec<u8> {
        let mut e = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        e.write_all(bytes).unwrap();
        e.finish().unwrap()
    }

    fn unzip(p: &Path) -> BTreeMap<String, String> {
        let mut z = zip::ZipArchive::new(std::fs::File::open(p).unwrap()).unwrap();
        (0..z.len())
            .map(|i| {
                let mut f = z.by_index(i).unwrap();
                let mut s = String::new();
                f.read_to_string(&mut s).unwrap();
                (f.name().unwrap().into_owned(), s)
            })
            .collect()
    }

    /// The smallest whole zip: an empty one, its end-of-central-directory record alone.
    const V4: &[u8] = b"PK\x05\x06\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0";

    #[test]
    fn v4_zips_pass_through_and_v3_files_are_zipped_inflated() {
        let d = tempfile::tempdir().unwrap();
        let srv = d.path().join("srv");
        std::fs::create_dir_all(srv.join("1/dist4")).unwrap();
        std::fs::write(srv.join("1/dist4/dist4.zip"), V4).unwrap();
        std::fs::create_dir_all(srv.join("1/dist3/sub")).unwrap();
        std::fs::write(srv.join("1/dist3/a.txt"), b"plain").unwrap();
        std::fs::write(srv.join("1/dist3/sub/b.txt.gz__"), gz(b"inflated")).unwrap();
        let got = collect(&srv, &d.path().join("out")).unwrap();
        let names: Vec<_> = got.artifacts.iter().map(|a| a.name.as_str()).collect();
        assert_eq!(names, ["dist3", "dist4"]);
        assert_eq!(std::fs::read(&got.artifacts[1].zip).unwrap(), V4);
        assert_eq!(
            unzip(&got.artifacts[0].zip),
            BTreeMap::from([
                ("a.txt".to_string(), "plain".to_string()),
                ("sub/b.txt".to_string(), "inflated".to_string()),
            ])
        );
        assert!(got.skipped.is_empty());
        assert!(collect(&d.path().join("none"), &d.path().join("o2"))
            .unwrap()
            .artifacts
            .is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn symlinks_are_not_followed() {
        let d = tempfile::tempdir().unwrap();
        let srv = d.path().join("srv");
        std::fs::create_dir_all(srv.join("1/a")).unwrap();
        std::fs::write(srv.join("1/a/ok.txt"), b"ok").unwrap();
        std::os::unix::fs::symlink("/etc/hosts", srv.join("1/a/hosts")).unwrap();
        let got = collect(&srv, &d.path().join("out")).unwrap();
        let entries = unzip(&got.artifacts[0].zip);
        assert_eq!(entries.keys().collect::<Vec<_>>(), ["ok.txt"]);
    }

    #[test]
    fn names_that_look_alike_keep_their_own_zips_and_an_unfinished_upload_is_left_out() {
        let d = tempfile::tempdir().unwrap();
        let srv = d.path().join("srv");
        for (name, body) in [("a b", "space"), ("a_b", "underscore")] {
            std::fs::create_dir_all(srv.join("1").join(name)).unwrap();
            std::fs::write(srv.join("1").join(name).join("f.txt"), body).unwrap();
        }
        std::fs::create_dir_all(srv.join("1/cut")).unwrap();
        std::fs::write(srv.join("1/cut/cut.zip"), b"PK\x03\x04 half an upload").unwrap();
        let got = collect(&srv, &d.path().join("out")).unwrap();
        assert_eq!(got.artifacts.len(), 2);
        assert_ne!(got.artifacts[0].zip, got.artifacts[1].zip, "no shared zip");
        assert_eq!(unzip(&got.artifacts[0].zip)["f.txt"], "space");
        assert_eq!(unzip(&got.artifacts[1].zip)["f.txt"], "underscore");
        assert_eq!(got.skipped, ["cut (its upload did not finish)"]);
        assert!(
            !got.skipped[0].contains(d.path().to_str().unwrap()),
            "no host path in a public summary"
        );
    }

    #[test]
    fn names_become_safe_file_names() {
        assert_eq!(file_name("dist-1.0_x"), "dist-1.0_x");
        assert_eq!(file_name("a/b c"), "a_b_c");
        assert_eq!(file_name(".."), "artifact");
        assert_eq!(file_name(""), "artifact");
        assert_eq!(file_name(&"x".repeat(300)).len(), 100);
    }

    #[test]
    fn artifacts_go_to_the_jobs_whose_logs_name_them() {
        let log = "[a/up] | Artifact dist has been successfully uploaded! Final size is 3 bytes.\n";
        assert_eq!(uploaded_by(log), ["dist"]);
        let arts = [
            Artifact {
                name: "dist".into(),
                zip: "d.zip".into(),
            },
            Artifact {
                name: "lost".into(),
                zip: "l.zip".into(),
            },
        ];
        let logs = BTreeMap::from([
            ("up".to_string(), log.to_string()),
            ("other".to_string(), "no uploads".to_string()),
        ]);
        let got = assign(&arts, &logs, &["up", "other"]);
        let names = |j: &str| got[j].iter().map(|a| a.name.as_str()).collect::<Vec<_>>();
        assert_eq!(names("up"), ["dist", "lost"]);
        assert_eq!(
            names("other"),
            ["lost"],
            "an artifact no log names goes on every job"
        );
    }

    fn make_zip(entries: &[(&str, &[u8], Option<u32>)]) -> Vec<u8> {
        let mut cur = std::io::Cursor::new(Vec::new());
        {
            let mut w = zip::ZipWriter::new(&mut cur);
            for &(name, body, mode) in entries {
                let mut opts = zip::write::SimpleFileOptions::default()
                    .compression_method(zip::CompressionMethod::Deflated);
                if let Some(m) = mode {
                    opts = opts.unix_permissions(m);
                }
                w.start_file(name, opts).unwrap();
                w.write_all(body).unwrap();
            }
            w.finish().unwrap();
        }
        cur.into_inner()
    }

    #[test]
    fn collect_enforces_workflow_cap_before_packing_extra_artifacts() {
        let d = tempfile::tempdir().unwrap();
        let srv = d.path().join("srv");
        // Verify multi-job workflows can collect more than MAX_PER_JOB artifacts.
        let cap = MAX_PER_JOB + 2;
        for i in 0..(cap + 3) {
            let name = format!("art-{i:03}");
            let dir = srv.join("1").join(&name);
            std::fs::create_dir_all(&dir).unwrap();
            if i < cap {
                std::fs::write(dir.join("ok.txt"), b"ok").unwrap();
            } else {
                // Invalid v4 zip that would fail if collect() read it; cap must trigger first.
                std::fs::write(dir.join(format!("{name}.zip")), b"unfinished").unwrap();
            }
        }
        let out = d.path().join("out");
        let got = collect_with_limits(
            &srv,
            &out,
            cap,
            MAX_ARTIFACT_BYTES,
            MAX_TOTAL_ARTIFACT_BYTES,
        )
        .unwrap();
        assert_eq!(got.artifacts.len(), cap);
        assert_eq!(
            got.skipped,
            [format!(
                "3 more artifact(s) not collected (limit of {cap} reached)"
            )]
        );
        assert_eq!(std::fs::read_dir(&out).unwrap().count(), cap);

        // And default collect() accepts > MAX_PER_JOB (up to MAX_PER_WORKFLOW).
        let out2 = d.path().join("out2");
        let srv2 = d.path().join("srv2");
        for i in 0..(MAX_PER_JOB + 3) {
            let dir = srv2.join("1").join(format!("multi-{i:02}"));
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("ok.txt"), b"ok").unwrap();
        }
        let got2 = collect(&srv2, &out2).unwrap();
        assert_eq!(got2.artifacts.len(), MAX_PER_JOB + 3);
        assert!(got2.skipped.is_empty());
    }

    #[test]
    fn collect_enforces_cumulative_byte_limit_and_streaming_gz_limit() {
        let d = tempfile::tempdir().unwrap();
        let srv = d.path().join("srv");
        for i in 0..3 {
            let dir = srv.join("1").join(format!("a{i}"));
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("data.bin"), vec![b'x'; 600]).unwrap();
        }
        // Per-artifact limit 1000, cumulative limit 1500: first 2 succeed (1200B), 3rd skipped.
        let out = d.path().join("out");
        let got = collect_with_limits(&srv, &out, MAX_PER_JOB, 1000, 1500).unwrap();
        assert_eq!(got.artifacts.len(), 2);
        assert_eq!(got.skipped, ["a2 (exceeds cumulative artifact size limit)"]);

        // Gzip bomb whose inflated size exceeds per-artifact cap is rejected while streaming.
        let srv2 = d.path().join("srv2");
        std::fs::create_dir_all(srv2.join("1/bomb")).unwrap();
        std::fs::write(srv2.join("1/bomb/big.txt.gz__"), gz(&vec![b'z'; 4096])).unwrap();
        let got2 =
            collect_with_limits(&srv2, &d.path().join("out2"), MAX_PER_JOB, 1024, 2048).unwrap();
        assert!(got2.artifacts.is_empty());
        assert_eq!(got2.skipped.len(), 1);
    }

    fn make_symlink_zip(name: &str, target: &str) -> Vec<u8> {
        let mut cur = std::io::Cursor::new(Vec::new());
        {
            let mut w = zip::ZipWriter::new(&mut cur);
            w.add_symlink(name, target, zip::write::SimpleFileOptions::default())
                .unwrap();
            w.finish().unwrap();
        }
        cur.into_inner()
    }

    #[test]
    fn v4_zip_rejects_zip_slip_backslashes_drive_prefixes_and_symlinks() {
        let d = tempfile::tempdir().unwrap();
        let srv = d.path().join("srv");

        let cases: &[(&str, Vec<u8>, &str)] = &[
            (
                "dotdot",
                make_zip(&[("../escape.txt", b"x", None)]),
                "unsafe path",
            ),
            (
                "nested_dotdot",
                make_zip(&[("a/../../escape.txt", b"x", None)]),
                "unsafe path",
            ),
            (
                "abs",
                make_zip(&[("/etc/passwd", b"x", None)]),
                "unsafe path",
            ),
            (
                "backslash",
                make_zip(&[(r"foo\bar.txt", b"x", None)]),
                "unsafe path",
            ),
            (
                "drive",
                make_zip(&[("C:evil.txt", b"x", None)]),
                "unsafe path",
            ),
            (
                "symlink",
                make_symlink_zip("link", "/etc/passwd"),
                "symlink",
            ),
            (
                "good",
                make_zip(&[("sub/ok.txt", b"hello", Some(0o100_644))]),
                "",
            ),
        ];

        for (name, bytes, _) in cases {
            let adir = srv.join("1").join(name);
            std::fs::create_dir_all(&adir).unwrap();
            std::fs::write(adir.join(format!("{name}.zip")), bytes).unwrap();
        }

        let got = collect(&srv, &d.path().join("out")).unwrap();
        let accepted: Vec<&str> = got.artifacts.iter().map(|a| a.name.as_str()).collect();
        assert_eq!(accepted, ["good"]);
        for (name, _, expected_reason) in cases {
            if !expected_reason.is_empty() {
                assert!(
                    got.skipped
                        .iter()
                        .any(|s| s.starts_with(&format!("{name} (")) && s.contains(expected_reason)),
                    "expected {name} skipped with {expected_reason:?}, got {:?}",
                    got.skipped
                );
            }
        }
    }

    #[test]
    fn v4_zip_rejects_duplicate_entry_names_hiding_symlink() {
        let mut cur = std::io::Cursor::new(Vec::new());
        {
            let mut w = zip::ZipWriter::new(&mut cur);
            w.add_symlink(
                "linkA",
                "/etc/passwd",
                zip::write::SimpleFileOptions::default(),
            )
            .unwrap();
            // zip's writer refuses duplicate names directly, so write a same-length
            // placeholder and patch both local and central-directory headers below.
            w.start_file(
                "linkB",
                zip::write::SimpleFileOptions::default().unix_permissions(0o100_644),
            )
            .unwrap();
            w.write_all(b"harmless").unwrap();
            w.finish().unwrap();
        }
        let mut bytes = cur.into_inner();
        let mut replaced = 0usize;
        for i in 0..bytes.len().saturating_sub(4) {
            if &bytes[i..i + 5] == b"linkB" {
                bytes[i..i + 5].copy_from_slice(b"linkA");
                replaced += 1;
            }
        }
        assert_eq!(replaced, 2, "expected local and central directory headers");
        let d = tempfile::tempdir().unwrap();
        let srv = d.path().join("srv");
        let adir = srv.join("1/dupsym");
        std::fs::create_dir_all(&adir).unwrap();
        std::fs::write(adir.join("dupsym.zip"), bytes).unwrap();

        let got = collect(&srv, &d.path().join("out")).unwrap();
        assert!(got.artifacts.is_empty());
        assert_eq!(got.skipped, ["dupsym (zip contains duplicate entry names)"]);
    }
}
