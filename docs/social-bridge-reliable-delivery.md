# Social bridge reliable intake and late replies

Gugo's native bridge keeps its existing access/contact approval and channel UI.
It adapts the durable route/late-reply principle described by dsh-im's
[deferred delivery design](https://github.com/xmanrui/dsh-im/blob/main/docs/deferred-delivery.md);
it does not install or execute the upstream plugin.

- A positively verified one-to-one user event is claimed in SQLite before
  approval or agent work, scoped to owner, connector, provider, external
  chat, sender and provider event ID. Telegram uses the original message's
  update ID (stable message ID fallback); Feishu/QQ and WeChat iLink use
  stable message IDs. Events without trustworthy identity are dropped
  without a receipt or task; unsafe numeric IDs are not rounded. Telegram
  edited-message updates do not become new user commands.
- A webhook acknowledgment is not task success: it confirms admitted intake
  or an intentional drop. Signed group, unknown and unsupported callbacks
  cannot start agent work. Polling advances its cursor after successful
  intake or an explicit skip. The approval path does not run vision/model
  work for unapproved contacts; repeated admitted parked event IDs reuse
  the same approval. Blocked contacts are blocked even in open mode, with
  no new durable receipt rows. See [direct-message safety](IM_DIRECT_MESSAGE_SAFETY.md)
  for the verified provider boundary.
- The receipt records the existing channel/user-message route, not the inbound
  or outbound text, provider payload, or token. It waits for the agent's
  terminal channel reply independently of the original short wait timeout.
  A completed final reply can be delivered after a runtime restart if the
  exact verified-private route, live binding and authorization still exist.
  A restart does not reconstruct or blindly rerun an interrupted model
  request. The versioned private binding rejects old unverified waiting or
  parked routes (their history and dedup identity remain); previously
  interrupted dispatches/sends are unknown. New private channel mappings
  bind peer, sender and integration binding without rewriting legacy
  mappings/transcripts, while receipts retain the actual provider chat ID.
- Immediately before outbound delivery, the worker checks the exact owner,
  enabled integration/provider binding (including stored configuration and
  credential digest), external contact and channel route. A fresh WeChat
  context token is kept only in memory and tied to that receipt; losing it
  makes reply unavailable rather than substituting a different conversation
  token. QQ replies without a stable message reference are also unavailable.
- Only the receipt-authorized deferred worker may claim a sending state
  before contacting the provider; the legacy raw reply helper is fail-closed.
  Provider acceptance marks sent, definite missing context/route is unavailable,
  and timeout/ambiguous response or interrupted sending is unknown. Unknown
  outcomes are never automatically resent. Sending is bounded to four routes
  at a time with a 45-second wait deadline. This is not exactly-once delivery
  or proof that the recipient has seen the message.
- Waiting and parked receipts expire after 24 hours. Intake and parked
  payloads commit atomically. Per owner/integration/provider there are
  separate caps of 128 active trusted receipts, 32 active parked receipts
  (4 per sender), 512 retained receipts linked to parking, and 10,000 total
  retained receipts. Untrusted parked payloads are limited to 64 KiB.
  Additional refused intake is not an admitted task. Terminal/uncertain
  tombstones age out after 30 days; retries beyond this window are not
  covered by deduplication. Blocking a contact retires its pending items
  but does not rewrite work already dispatched or uncertain. The latest
  state and regression evidence are summarized in [P0 reliability hardening](P0_RELIABILITY_2026-12-27.md);
  verification uses mock adapters and isolated SQLite, not live accounts.

The receipt table was added by migration v126. This private-binding upgrade
requires no further schema migration. The architecture permits a
future authenticated receipt-status interface without exposing credentials or
internal routing IDs to external webhook senders.
