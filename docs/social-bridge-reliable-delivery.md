# Social bridge reliable intake and late replies

Gugo's native bridge keeps its existing access/contact approval and channel UI.
It adapts the durable route/late-reply principle described by dsh-im's
[deferred delivery design](https://github.com/xmanrui/dsh-im/blob/main/docs/deferred-delivery.md);
it does not install or execute the upstream plugin.

- Each identified inbound event is claimed in SQLite before approval or agent
  work, scoped to the owner, connector, provider, external chat, and provider
  event ID. Telegram uses the update ID (message ID fallback), Feishu/QQ use
  message IDs, and WeChat iLink uses a reliable message ID when available.
  Events without a trustworthy provider ID have a local receipt, but cannot
  be deduplicated across retries. Unsafe numeric IDs are not rounded.
- The webhook acknowledges durable intake, not task success. Polling advances
  its cursor only after intake succeeds. The ordinary approval path does not
  run vision/model work for unapproved contacts; repeated parked event IDs
  reuse the same approval. A blocked contact is blocked even in open mode.
- The receipt records the existing channel/user-message route, not the inbound
  or outbound text, provider payload, or token. It waits for the agent's
  terminal channel reply independently of the original short wait timeout.
  A completed final reply can be delivered after a runtime restart if the
  exact route, live binding and authorization still exist. A restart does not
  reconstruct or blindly rerun an interrupted model request.
- Immediately before outbound delivery, the worker checks the exact owner,
  enabled integration/provider binding (including stored configuration and
  credential digest), external contact and channel route. A fresh WeChat
  context token is kept only in memory and tied to that receipt; losing it
  makes reply unavailable rather than substituting a different conversation
  token. QQ replies without a stable message reference are also unavailable.
- Outbound delivery claims a sending state before contacting the provider.
  Provider acceptance marks sent, definite missing context/route is unavailable,
  and timeout/ambiguous response or interrupted sending is unknown. Unknown
  outcomes are never automatically resent. Sending is bounded to four routes
  at a time with a 45-second wait deadline. This is not exactly-once delivery
  or proof that the recipient has seen the message.
- Waiting receipts expire after 24 hours. A connector retains at most 128
  active (including parked approvals) and 10,000 total receipts, rejecting
  additional intake rather than silently evicting active work. Terminal
  tombstones age out after 30 days; retries beyond this window are not covered
  by deduplication. Interrupted dispatches are marked unknown on fresh startup;
  interrupted or failed send states do not become pending again. These
  reliability guarantees are verified with mock adapters and isolated SQLite,
  not live provider accounts.

The receipt table is added by migration v126. The architecture permits a
future authenticated receipt-status interface without exposing credentials or
internal routing IDs to external webhook senders.
