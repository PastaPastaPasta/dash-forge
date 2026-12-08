//! Delivery to one subscriber: instant mail and push, or the daily digest, inside the quotas.
//!
//! Each notice reaches an identity once ([`Store::mark_sent`]). Instant notices past the
//! subscriber's daily cap go into the digest instead; the global daily budget is the ceiling on
//! everything. A mail the SMTP server refuses for good counts as a failure, and three in a row
//! pause the address (the subscriber sees it in Settings and can confirm it again). A push
//! subscription the push service calls gone (404/410) is deleted.

use std::fmt::Write as _;
use std::sync::Arc;

use serde::{Deserialize, Serialize};

use forge_relay::sinks::send::SendError;

use crate::crypto::Vault;
use crate::error::Result;
use crate::mail::{Mail, Mailer};
use crate::push::{check_target, PushMessage, PushOutcome, PushTarget, Pusher};
use crate::store::{Delivery, Store, Subscriber};

/// Why a notice reached someone (strongest first).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Reason {
    /// A review was requested from them.
    ReviewRequested,
    /// They were assigned.
    Assigned,
    /// They were @mentioned.
    Mentioned,
    /// They opened or commented on the thread.
    Participating,
    /// A release of a repo they follow.
    Release,
    /// Activity on a repo they watch, own or belong to.
    Watching,
    /// Activity in a private repo they belong to (metadata only).
    PrivateActivity,
}

impl Reason {
    /// "You are receiving this because …".
    pub fn because(self) -> &'static str {
        match self {
            Self::ReviewRequested => "your review was requested",
            Self::Assigned => "you were assigned",
            Self::Mentioned => "you were mentioned",
            Self::Participating => "you took part in this conversation",
            Self::Release => "you follow this repository's releases",
            Self::Watching => "you watch this repository, or own or belong to it",
            Self::PrivateActivity => {
                "you asked to hear about activity in private repositories you belong to"
            }
        }
    }
}

/// A notice for one subscriber.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OutNotice {
    /// A stable id (the same activity never notifies twice).
    pub id: String,
    /// The repo id.
    pub repo_id: String,
    /// The repo as people read it.
    pub repo: String,
    /// One line.
    pub title: String,
    /// An excerpt (empty for private repos).
    pub excerpt: String,
    /// The forge-web page.
    pub url: String,
    /// A tag grouping notices of one thread (push replaces the older one).
    pub tag: String,
    /// Why.
    pub reason: Reason,
}

/// Sends notices.
pub struct Dispatcher {
    /// The store.
    pub store: Store,
    /// The data key.
    pub vault: Arc<Vault>,
    /// Email, when configured.
    pub mailer: Option<Arc<dyn Mailer>>,
    /// Web Push, when configured.
    pub pusher: Option<Arc<dyn Pusher>>,
    /// This service's public URL.
    pub public_url: String,
    /// The forge-web origin.
    pub web_url: String,
    /// The operator name.
    pub operator: String,
    /// The operator's contact, for footers.
    pub contact: Option<String>,
    /// Sends per subscriber per day.
    pub per_user_daily: u64,
    /// Sends per day in total.
    pub daily_budget: u64,
    /// Allowed push service hosts (re-checked before sending to stored subscriptions).
    pub push_hosts: Vec<String>,
    /// Local test mode (allows loopback push endpoints).
    pub insecure_local: bool,
}

/// Mail failures in a row that pause an address.
pub const PAUSE_AFTER_FAILURES: u32 = 3;

/// Result of attempting one email delivery.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MailOutcome {
    /// Accepted by SMTP.
    Sent,
    /// Permanently refused (counted toward pausing the address; do not retry).
    Permanent,
    /// Transient failure (may succeed on a later retry).
    Transient,
}

impl Dispatcher {
    /// The one-click unsubscribe URL for a subscriber.
    pub fn unsubscribe_url(&self, s: &Subscriber) -> String {
        format!(
            "{}/u/{}",
            self.public_url,
            self.vault.unsubscribe_token(&s.identity, s.unsub_epoch)
        )
    }

    fn footer(&self, s: &Subscriber, why: &str) -> String {
        let mut f = format!(
            "-- \nYou are receiving this because {why}.\n\
             Manage notifications: {}/settings/notifications/\n\
             Stop all email from this service: {}\n\
             Notifications are hints from {} (forge-notify): open Forge to see what is on chain.\n",
            self.web_url,
            self.unsubscribe_url(s),
            self.operator,
        );
        if let Some(c) = &self.contact {
            let _ = writeln!(f, "Contact: {c}");
        }
        f
    }

    /// Deliver `n` to `identity` now, or queue it for the digest.
    pub async fn deliver(&self, identity: &str, n: &OutNotice) -> Result<()> {
        let Some(s) = self.store.subscriber(identity)? else {
            return Ok(());
        };
        if s.prefs.muted_repos.contains(&n.repo_id) {
            return Ok(());
        }
        if !self.store.mark_sent(identity, &n.id)? {
            return Ok(());
        }
        // A daily digest needs a working address. Without one (a push-only subscriber) the
        // notices go as pushes when they happen, rather than into a digest that is never sent.
        let can_digest = s.mail_ok() && self.mailer.is_some();
        let daily = can_digest && s.prefs.delivery == Delivery::Daily;
        let over_cap = !daily
            && !self
                .store
                .take_quota(&format!("user:{identity}"), self.per_user_daily)?;
        if daily || (over_cap && can_digest) {
            let queued = (|| -> Result<bool> {
                let item = serde_json::to_string(n)
                    .map_err(|e| crate::error::NotifyError::Internal(e.to_string()))?;
                self.store.push_digest(identity, &item)
            })();
            match queued {
                Ok(true) => {}
                Ok(false) => {
                    tracing::debug!("a subscriber's digest queue is full; notice skipped");
                }
                Err(e) => {
                    let _ = self.store.unmark_sent(identity, &n.id);
                    return Err(e);
                }
            }
            return Ok(());
        }
        if over_cap {
            // Past the cap with no digest to hold it: the cap bounds what one identity can
            // draw from the shared daily budget.
            tracing::debug!("a push-only subscriber is past the daily cap; notice skipped");
            return Ok(());
        }
        let mut delivered_any = false;
        let mut permanent_mail_failed = false;
        let mut transient_failed = false;
        if s.mail_ok() {
            if let Some(m) = &self.mailer {
                match self.store.take_quota("global", self.daily_budget) {
                    Ok(true) => match self.mail_one(m.as_ref(), &s, n).await {
                        Ok(MailOutcome::Sent) => delivered_any = true,
                        Ok(MailOutcome::Permanent) => permanent_mail_failed = true,
                        Ok(MailOutcome::Transient) => transient_failed = true,
                        Err(e) => {
                            let _ = self.store.unmark_sent(identity, &n.id);
                            return Err(e);
                        }
                    },
                    Ok(false) => {
                        tracing::warn!("the daily send budget is used up; mail skipped");
                    }
                    Err(e) => {
                        let _ = self.store.unmark_sent(identity, &n.id);
                        return Err(e);
                    }
                }
            }
        }
        if s.prefs.push {
            match self.push_all(&s, n).await {
                Ok((push_sent, push_transient)) => {
                    delivered_any |= push_sent;
                    transient_failed |= push_transient;
                }
                Err(e) => {
                    if !delivered_any && !permanent_mail_failed {
                        let _ = self.store.unmark_sent(identity, &n.id);
                    }
                    return Err(e);
                }
            }
        }
        if !delivered_any && transient_failed && !permanent_mail_failed {
            // Nothing reached the subscriber because of a transient transport failure (and no
            // permanent mail failure was already counted against the address): release the dedupe
            // mark so a retry can still deliver it.
            let _ = self.store.unmark_sent(identity, &n.id);
        }
        Ok(())
    }

    async fn mail_one(&self, m: &dyn Mailer, s: &Subscriber, n: &OutNotice) -> Result<MailOutcome> {
        let Some(sealed) = &s.email_sealed else {
            return Ok(MailOutcome::Permanent);
        };
        let to = self
            .vault
            .open_string(&email_context(&s.identity), sealed)?;
        let mut text = format!("{}\n", n.title);
        if !n.excerpt.is_empty() {
            text.push('\n');
            for line in n.excerpt.lines() {
                text.push_str("> ");
                text.push_str(line);
                text.push('\n');
            }
        }
        let _ = write!(text, "\nOpen it: {}\n\n", n.url);
        text.push_str(&self.footer(s, n.reason.because()));
        let mail = Mail {
            to: to.to_string(),
            subject: format!("[{}] {}", n.repo, n.title),
            text,
            unsubscribe: Some(self.unsubscribe_url(s)),
        };
        self.send_mail_outcome(m, s, &mail).await
    }

    /// Send a mail, counting a permanent failure against the address. Whether it was sent.
    pub async fn send_mail(&self, m: &dyn Mailer, s: &Subscriber, mail: &Mail) -> Result<bool> {
        Ok(self.send_mail_outcome(m, s, mail).await? == MailOutcome::Sent)
    }

    async fn send_mail_outcome(
        &self,
        m: &dyn Mailer,
        s: &Subscriber,
        mail: &Mail,
    ) -> Result<MailOutcome> {
        match m.send(mail).await {
            Ok(()) => {
                // SMTP already accepted the message: a local DB error updating failure counters
                // must not roll back `sent` and trigger a duplicate email.
                if let Err(e) = self.store.email_ok(&s.identity) {
                    tracing::warn!(error = %e, "recording mail delivery failed");
                }
                Ok(MailOutcome::Sent)
            }
            Err(SendError::Permanent(why)) => {
                let paused = self.store.email_failed(&s.identity, PAUSE_AFTER_FAILURES)?;
                tracing::warn!(error = %why, paused, "mail refused");
                Ok(MailOutcome::Permanent)
            }
            Err(e) => {
                // A transient failure does not count against the address.
                tracing::warn!(error = %e, "mail failed");
                Ok(MailOutcome::Transient)
            }
        }
    }

    /// Deliver `n` to every allowed push endpoint. Returns `(sent_any, transient_failed)`.
    async fn push_all(&self, s: &Subscriber, n: &OutNotice) -> Result<(bool, bool)> {
        let Some(p) = &self.pusher else {
            return Ok((false, false));
        };
        let message = PushMessage {
            title: n.repo.clone(),
            body: n.title.clone(),
            url: n.url.clone(),
            tag: n.tag.clone(),
        };
        let mut sent_any = false;
        let mut transient_failed = false;
        for row in self.store.pushes(&s.identity)? {
            let plain = self.vault.open(&push_context(&s.identity), &row.sealed)?;
            let Ok(target) = serde_json::from_slice::<PushTarget>(&plain) else {
                continue;
            };
            if let Err(e) = check_target(&target, &self.push_hosts, self.insecure_local) {
                tracing::warn!(error = %e, "skipping stored push subscription outside allowlist");
                continue;
            }
            if !self.store.take_quota("global", self.daily_budget)? {
                tracing::warn!("the daily send budget is used up; push skipped");
                return Ok((sent_any, transient_failed));
            }
            match p.push(&target, &message).await {
                PushOutcome::Sent => sent_any = true,
                PushOutcome::Gone => {
                    tracing::info!("a push subscription is gone; removed");
                    self.store.drop_push(row.id)?;
                }
                PushOutcome::Failed(why) => {
                    tracing::warn!(error = %why, "push failed");
                    transient_failed = true;
                }
            }
        }
        Ok((sent_any, transient_failed))
    }

    /// Send every waiting digest (once a day).
    pub async fn send_digests(&self) -> Result<usize> {
        let Some(m) = &self.mailer else {
            return Ok(0);
        };
        let mut sent = 0;
        for identity in self.store.digest_identities()? {
            let (raw, upto) = self.store.digest(&identity)?;
            let items: Vec<OutNotice> = raw
                .iter()
                .filter_map(|i| serde_json::from_str(i).ok())
                .collect();
            let Some(s) = self.store.subscriber(&identity)? else {
                self.store.drop_digest(&identity, upto)?;
                continue;
            };
            if items.is_empty() {
                self.store.drop_digest(&identity, upto)?;
                continue;
            }
            // A digest that cannot go now (mail paused or off, the day's budget spent, a failed
            // send) keeps its items for the next one; the daily purge drops them after 7 days.
            let Some(sealed) = s.email_sealed.as_ref().filter(|_| s.mail_ok()) else {
                continue;
            };
            if !self.store.take_quota("global", self.daily_budget)? {
                tracing::warn!("the daily send budget is used up; digest kept for tomorrow");
                continue;
            }
            let to = self.vault.open_string(&email_context(&identity), sealed)?;
            let mut text = format!("{} notifications since the last digest.\n", items.len());
            let mut repo = String::new();
            for n in &items {
                if n.repo != repo {
                    repo.clone_from(&n.repo);
                    let _ = write!(text, "\n{repo}\n");
                }
                let _ = write!(text, "  - {}\n    {}\n", n.title, n.url);
            }
            text.push('\n');
            text.push_str(&self.footer(&s, "you chose a daily digest"));
            let mail = Mail {
                to: to.to_string(),
                subject: format!("Dash Forge: {} notifications", items.len()),
                text,
                unsubscribe: Some(self.unsubscribe_url(&s)),
            };
            if self.send_mail(m.as_ref(), &s, &mail).await? {
                self.store.drop_digest(&identity, upto)?;
                sent += 1;
            }
        }
        Ok(sent)
    }
}

/// The associated data an address is sealed under.
pub fn email_context(identity: &str) -> String {
    format!("email:{identity}")
}

/// The associated data a push subscription is sealed under.
pub fn push_context(identity: &str) -> String {
    format!("push:{identity}")
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};

    use super::*;
    use crate::mail::{CaptureMailer, SendFuture};
    use crate::push::CapturePusher;
    use crate::store::{Pending, Prefs};

    const ID: &str = "FrNpRnZQPP5gLFAjD7Foz4tZaML5DJ88CqaCvAkYNYjU";

    /// Fails (temporarily) while `down` is set, else captures.
    #[derive(Default)]
    struct FlakyMailer {
        down: AtomicBool,
        inner: CaptureMailer,
    }

    impl Mailer for FlakyMailer {
        fn send<'a>(&'a self, mail: &'a Mail) -> SendFuture<'a> {
            if self.down.load(Ordering::SeqCst) {
                return Box::pin(async {
                    Err(SendError::Retry {
                        after: None,
                        why: "down".into(),
                    })
                });
            }
            self.inner.send(mail)
        }
    }

    fn dispatcher(mailer: Option<Arc<dyn Mailer>>, pusher: Arc<CapturePusher>) -> Dispatcher {
        Dispatcher {
            store: Store::memory().unwrap(),
            vault: Arc::new(Vault::new(&[3; 32])),
            mailer,
            pusher: Some(pusher),
            public_url: "https://notify.test".into(),
            web_url: "https://forge.test".into(),
            operator: "notify.test".into(),
            contact: None,
            per_user_daily: 1,
            daily_budget: 100,
            push_hosts: vec!["fcm.googleapis.com".into()],
            insecure_local: false,
        }
    }

    fn valid_push_target(endpoint: &str) -> PushTarget {
        use base64::engine::general_purpose::URL_SAFE_NO_PAD;
        use base64::Engine as _;
        use web_push_native::p256::elliptic_curve::sec1::ToEncodedPoint as _;

        let ua = web_push_native::p256::SecretKey::random(&mut rand::rngs::OsRng);
        PushTarget {
            endpoint: endpoint.into(),
            p256dh: URL_SAFE_NO_PAD.encode(ua.public_key().to_encoded_point(false).as_bytes()),
            auth: URL_SAFE_NO_PAD.encode([7u8; 16]),
        }
    }

    fn subscribe(d: &Dispatcher, email: Option<&str>, delivery: Delivery) {
        d.store.ensure_subscriber(ID).unwrap();
        d.store
            .set_prefs(
                ID,
                &Prefs {
                    delivery,
                    ..Prefs::default()
                },
            )
            .unwrap();
        if let Some(email) = email {
            d.store
                .add_pending(
                    "tok",
                    &Pending {
                        identity: ID.into(),
                        email_sealed: d.vault.seal(&email_context(ID), email.as_bytes()).unwrap(),
                        email_idx: d.vault.email_index(email),
                        expires_at: crate::store::now_ms() + 60_000,
                    },
                )
                .unwrap();
            d.store.confirm_pending("tok").unwrap().unwrap();
        }
        let target = valid_push_target("https://fcm.googleapis.com/x");
        let plain = serde_json::to_vec(&target).unwrap();
        d.store
            .add_push(
                ID,
                "h",
                &d.vault.seal(&push_context(ID), &plain).unwrap(),
                None,
            )
            .unwrap();
    }

    fn notice(id: &str) -> OutNotice {
        OutNotice {
            id: id.into(),
            repo_id: "R".into(),
            repo: "alice/x".into(),
            title: format!("notice {id}"),
            excerpt: String::new(),
            url: "https://forge.test/x".into(),
            tag: "t".into(),
            reason: Reason::Watching,
        }
    }

    #[tokio::test]
    async fn a_digest_that_fails_to_go_keeps_its_items() {
        let mailer = Arc::new(FlakyMailer::default());
        let d = dispatcher(Some(Arc::clone(&mailer) as Arc<dyn Mailer>), Arc::default());
        subscribe(&d, Some("a@example.org"), Delivery::Daily);
        d.deliver(ID, &notice("1")).await.unwrap();
        d.deliver(ID, &notice("2")).await.unwrap();

        mailer.down.store(true, Ordering::SeqCst);
        assert_eq!(d.send_digests().await.unwrap(), 0);
        assert_eq!(d.store.digest(ID).unwrap().0.len(), 2);

        mailer.down.store(false, Ordering::SeqCst);
        assert_eq!(d.send_digests().await.unwrap(), 1);
        assert!(d.store.digest(ID).unwrap().0.is_empty());
        let sent = mailer.inner.sent.lock().unwrap();
        assert!(sent[0].text.contains("notice 1") && sent[0].text.contains("notice 2"));
    }

    #[tokio::test]
    async fn a_push_only_subscriber_on_daily_gets_pushes_up_to_the_cap() {
        let pusher = Arc::new(CapturePusher::default());
        let mailer: Arc<dyn Mailer> = Arc::new(CaptureMailer::default());
        let d = dispatcher(Some(mailer), Arc::clone(&pusher));
        subscribe(&d, None, Delivery::Daily);
        d.deliver(ID, &notice("1")).await.unwrap();
        d.deliver(ID, &notice("2")).await.unwrap(); // past the cap of 1
        assert_eq!(pusher.sent.lock().unwrap().len(), 1);
        assert!(d.store.digest(ID).unwrap().0.is_empty());
    }

    #[tokio::test]
    async fn stored_push_endpoints_are_revalidated_before_sending() {
        let pusher = Arc::new(CapturePusher::default());
        let d = dispatcher(None, Arc::clone(&pusher));
        d.store.ensure_subscriber(ID).unwrap();
        // Seed a disallowed endpoint directly in SQLite (e.g. stored before push_hosts tightened).
        let bad = valid_push_target("https://evil.example/fcm/send/1");
        let plain = serde_json::to_vec(&bad).unwrap();
        d.store
            .add_push(
                ID,
                "bad",
                &d.vault.seal(&push_context(ID), &plain).unwrap(),
                None,
            )
            .unwrap();
        d.deliver(ID, &notice("1")).await.unwrap();
        assert!(
            pusher.sent.lock().unwrap().is_empty(),
            "disallowed stored push endpoint must not be contacted"
        );
        let sent_today = d
            .store
            .gauges()
            .unwrap()
            .into_iter()
            .find(|(k, _)| *k == "forge_notify_sent_today")
            .unwrap()
            .1;
        assert_eq!(
            sent_today, 0,
            "skipped endpoint must not consume global budget"
        );
    }

    #[tokio::test]
    async fn daily_digest_queue_is_capped_per_subscriber() {
        let mailer = Arc::new(CaptureMailer::default());
        let d = dispatcher(Some(mailer), Arc::default());
        subscribe(&d, Some("a@example.org"), Delivery::Daily);
        let cap = crate::store::MAX_DIGEST_ITEMS_PER_USER;
        for i in 0..cap + 25 {
            d.deliver(ID, &notice(&format!("n-{i}"))).await.unwrap();
        }
        assert_eq!(d.store.digest(ID).unwrap().0.len(), cap);
    }

    #[derive(Default)]
    struct PermanentFailMailer;

    impl Mailer for PermanentFailMailer {
        fn send<'a>(&'a self, _mail: &'a Mail) -> SendFuture<'a> {
            Box::pin(async { Err(SendError::Permanent("550 unknown user".into())) })
        }
    }

    #[derive(Default)]
    struct FlakyPusher {
        down: AtomicBool,
        inner: CapturePusher,
    }

    impl Pusher for FlakyPusher {
        fn push<'a>(
            &'a self,
            target: &'a PushTarget,
            message: &'a PushMessage,
        ) -> crate::push::PushFuture<'a> {
            if self.down.load(Ordering::SeqCst) {
                return Box::pin(async { PushOutcome::Failed("503".into()) });
            }
            self.inner.push(target, message)
        }

        fn public_key(&self) -> String {
            self.inner.public_key()
        }
    }

    #[tokio::test]
    async fn transient_delivery_failure_unmarks_sent_for_retry_without_duplicating_partial_success()
    {
        let mailer = Arc::new(FlakyMailer::default());
        let pusher = Arc::new(FlakyPusher::default());
        let mut d = dispatcher(Some(Arc::clone(&mailer) as Arc<dyn Mailer>), Arc::default());
        d.pusher = Some(Arc::clone(&pusher) as Arc<dyn Pusher>);
        d.per_user_daily = 10;
        subscribe(&d, Some("a@example.org"), Delivery::Instant);

        // Both channels fail transiently -> sent mark is rolled back so retry succeeds.
        mailer.down.store(true, Ordering::SeqCst);
        pusher.down.store(true, Ordering::SeqCst);
        d.deliver(ID, &notice("retry-me")).await.unwrap();
        assert!(!d.store.is_sent(ID, "retry-me").unwrap());

        // Recovery delivers the notice once and keeps the sent mark.
        mailer.down.store(false, Ordering::SeqCst);
        pusher.down.store(false, Ordering::SeqCst);
        d.deliver(ID, &notice("retry-me")).await.unwrap();
        assert!(d.store.is_sent(ID, "retry-me").unwrap());
        assert_eq!(mailer.inner.sent.lock().unwrap().len(), 1);
        assert_eq!(pusher.inner.sent.lock().unwrap().len(), 1);

        // Partial delivery (mail fails transiently, push succeeds) keeps sent mark (no duplicate push).
        mailer.down.store(true, Ordering::SeqCst);
        d.deliver(ID, &notice("partial")).await.unwrap();
        assert!(d.store.is_sent(ID, "partial").unwrap());
        assert_eq!(pusher.inner.sent.lock().unwrap().len(), 2);
        mailer.down.store(false, Ordering::SeqCst);
        d.deliver(ID, &notice("partial")).await.unwrap();
        assert_eq!(pusher.inner.sent.lock().unwrap().len(), 2);

        // Permanent mail failure (even alongside a transient push failure) keeps `sent` so retries
        // cannot count multiple strikes against the address for one notice.
        let flaky_push = Arc::new(FlakyPusher::default());
        flaky_push.down.store(true, Ordering::SeqCst);
        let mut perm = dispatcher(Some(Arc::new(PermanentFailMailer)), Arc::default());
        perm.pusher = Some(Arc::clone(&flaky_push) as Arc<dyn Pusher>);
        perm.per_user_daily = 10;
        subscribe(&perm, Some("bad@example.org"), Delivery::Instant);
        perm.deliver(ID, &notice("perm")).await.unwrap();
        assert!(perm.store.is_sent(ID, "perm").unwrap());
    }
}
