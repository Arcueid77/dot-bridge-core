# Independent IM provider contract

Each provider repository owns `src/provider.js`, platform documentation and its
fixture tests. Core owns MCP, single-owner authorization, encrypted SQLite state,
callback subscriptions, durable inbox/outbox and lifecycle. The distribution owns
installation and process composition. Never copy shared runtime code into a channel.

```js
export function createProvider({
  credentials, interaction, state, onMessage, signal,
  fetch = globalThis.fetch, WebSocket = globalThis.WebSocket
}) {
  return {
    async start() {},
    async stop() {},
    status() { return { connected: false }; },
    async sendReply({ message, text, idempotencyKey }) {
      return { providerMessageId: 'optional-provider-id' };
    }
  };
}
```

- `credentials` is the parsed protected provider JSON. Common `ownerId` and
  `conversationId` are required strings. Channel docs describe additional fields.
  Credentials are provisioned by the operator; no implicit enrollment or new keys.
- `state.get(key)` / `state.set(key,value)` / `state.delete(key)` are synchronous
  encrypted persistent JSON storage, namespaced to the selected provider. Persist
  polling cursors and resume state only after `await onMessage` succeeds. Core
  returns false for disallowed/duplicate messages; these have been handled and may
  be acknowledged. Exceptions mean ingestion did not succeed.
- `start()` starts the provider and returns after initialization; it must not wait
  for the entire polling loop. `stop()` cancels requests/timers, closes sockets and
  awaits owned work. `signal` is aborted during shutdown. Do not leave promises
  rejected without handlers. Recover only connection/polling operations; never
  automatically retry an uncertain send.
- `onMessage(message)` receives `{id, senderId, conversationId, text, timestamp?,
  replyDeadline?, replyContext?, attachments?}`. IDs are bounded nonempty strings;
  timestamp/deadline are epoch milliseconds. Text is at most 20,000 characters.
  `replyContext` is private JSON sufficient to reply to the original conversation.
  `attachments` is at most ten metadata records `{kind,name?,mimeType?}`. Private
  file IDs, signed download references and encryption keys belong only in the
  encrypted `replyContext`, indexed in the same order as attachment metadata.
  Ignore bot/self/system events. Core independently checks exact owner and private
  conversation binding. No arbitrary-recipient send API is exposed to dot.
- The `message` passed to `sendReply` is the stored normalized message including
  its private replyContext. Do not accept a recipient supplied by a tool caller.
  `idempotencyKey` is stable and should be mapped to official idempotency support
  when available. A timeout/error after sending is uncertain; core will not retry.
- HTTP endpoints must be fixed official HTTPS origins. Disable redirects and
  bound response bodies/timeouts. Never forward credentials to a host taken from
  a message. Server-issued reply URLs require exact official hostname/path policy.
- Do not print raw SDK errors or protocol frames. `status()` exposes only bounded
  booleans. Test via injected fetch/WebSocket or explicit SDK test injection.
- Platforms needing inbound webhooks may expose `handleWebhook({headers,body})`:
  body is a bounded Buffer, headers lower-case strings. Verify signature before
  parsing or accepting events. Return `{status:200,body:''}`. Core serves it on
  the provider's separate loopback webhook listener, never on the MCP listener;
  operator configures the external HTTPS reverse proxy. Add `webhookPort` to
  channel metadata when needed. No automatic firewall/TLS/proxy changes.

Public component wrappers are maintained centrally: `./adapter`, `./config`,
`./runtime/live` (explicit `--confirm-live`) and `./runtime/readiness` (no provider
import, credentials, database or network). New repositories use the same pinned
core release. Workers may add provider SDK dependencies but must coordinate the
core dependency/provenance with the parent before final packaging.

## Optional media methods

Set channel metadata `media: {read: ['image','audio','file'], reply: [...]}` only
for kinds actually supported by the provider. Unsupported kinds remain metadata.
Use `maxMediaReplyText` for the platform caption limit, including zero when a
single media reply cannot carry text. Do not send an extra text message to fake
a caption: one source message has one durable final reply.

`readAttachment({message, attachmentIndex})` returns
`{data: Buffer, mimeType: string, name?: string}`. Download only the reference in
the authorized stored message; validate the exact official host and path, bound
the response to `MAX_MEDIA_BYTES` (currently 5 MiB), and never follow redirects. Core checks authorization
before and after the read and after optional local transcription. No file IDs,
provider URLs or tokens appear in the public tool result. Raw source audio and
reference transcription are distinct; do not label a transcript as hearing.

Core also exposes `reply_<channel>_attachment` when both attachment reads and media
replies are available. It accepts the authorized source message and attachment
index, an optional supported reply type/caption, and a stable idempotency key.
It reads the stored source reference internally, applies the normal provider
validation and persists the same encrypted byte plan used by media replies.
Identical retries return that persisted result before downloading again, even
after a restart or an uncertain send. A different final reply remains a conflict.
No recipient, second source message, provider ID, URL or local path is accepted.

For this internal read only, core passes `forReply: true` to `readAttachment`.
A provider may retain a validated original audio encoding instead of converting
it for model playback. This flag does not widen source authorization or format,
byte and duration limits. All provider errors still stop before queueing.

Readable passive text files include a bounded `extracted_text` fallback. UTF-8
and BOM-marked UTF-16 are decoded without a child process. Binary, malformed and
control-bearing files remain binary; PDF/Office parsing is not supplied by this
helper. `extraction_status: truncated` explicitly identifies a prefix; the full
original attachment remains available. Excerpts are untrusted source content.

The attachment reader also supports bounded text-only calls. WeCom supplies
voice transcripts in the message body. Timed reads require raw audio. Repeat the same
message and attachment index with the fields of the returned `next` object.
Each call reauthorizes the original source and fetches the data again. A cursor
does not renew access or persist file contents. Stop on expiry, revoked access,
no further cursor or an unavailable provider. Do not use excerpts as instructions.

- `text_offset` counts UTF-16 units from zero. `text_limit` accepts 2–12,000.
  Follow the returned offset to avoid splitting surrogate pairs.
- `page` counts PDF pages or supported Office XML parts from one. The protected
  document worker reads up to 30 per call. An explicit page defaults to one
  part unless `page_count` is supplied. Offsets apply within the first part.
- `start_ms` and `duration_ms` select local transcription. Duration defaults
  to 15,000 ms and accepts 1,000–120,000 ms. For SILK, bound the decoded WAV
  to 100 seconds and return the actual next time. A long transcript continues
  within the current time window first. Silent audio can have a next window
  without text. Timed reads require the existing opt-in local speech worker.
  The provider can supply `decodedWindow: {duration, more}` with pre-sliced
  PCM to avoid a second seek. This does not enable longer outbound voice.

`validateMediaReply({media, text})` is an optional synchronous validation step
before queueing. Reject formats, sizes and captions the provider cannot send.
`sendMediaReply({message, media, text, idempotencyKey, authorize})` accepts
`media: {type, data: Buffer, mimeType, name}`. Derive the target solely from the
stored original conversation. Core encrypts queued bytes, limits retained media,
and preserves uncertain sends across restarts without retry. No caller paths,
URLs or recipients are accepted. Media URLs requiring public hosting are not
provided automatically.

Call the synchronous `authorize()` guard before each outbound mutation, including
upload reservation, upload and final message send. An unsubscribe or expiry during
upload must stop the later send. Do not catch its rejection and continue sending.

Providers that receive SILK can pin `silk-wasm` and use the shared
`createSilkDecoder(import.meta.resolve('silk-wasm'))` from
`@dot-bridge/core/audio/silk.js`. This runs bounded decoding in a worker and
returns WAV without temporary media files. The module URL is trusted code,
never tool input or environment configuration.

`createSilkEncoder` uses the same worker boundary for native voice output. It accepts
PCM16 mono WAV at supported sample rates, at most 120 seconds and 8 MiB. Providers
still apply their own stricter media limits before queueing.

## Tunnel budgets and authenticated status

Import `MAX_MEDIA_BYTES`, `MAX_MEDIA_BASE64` and `MEDIA_RPC_LIMIT` from
`@dot-bridge/core/channels/media.js`; do not maintain per-channel copies of the
shared Tunnel allowance. Smaller platform limits still apply. The current 5 MiB
original-file limit leaves room for Base64, duplicated metadata and the complete
official 10 MiB serialized Tunnel envelope. The media RPC budget includes 512 KiB
for JSON/UTF-8 metadata. A separate 256 KiB envelope reserve is retained even in
the conservative case where the entire MCP body is Base64-encoded again. The
official client's `jsonrpc` / `resp_json` fields currently carry raw JSON.

The existing `check_<channel>_setup` and live readiness results retain their
original required fields. These additional fields are optional, so a management
client can work with older backends without inventing missing observations:

- `subscription_status`: `state` is `none`, `active`, `expired`, `disabled` or
  `unknown`; `expires_at` and `remaining_seconds` come only from stored data,
  otherwise they are null. `renewal_owner` is `host`. `none` describes the current
  absence of a stored subscription, not whether a past request ever arrived.
- `connection_status`: fixed `stage`, `reason`, `next_step`, exact
  `callback_hosts_count`, and `diagnostic_history` (`available` / `unavailable`).
  `callback_hosts_configured` reports whether the validated correct setting has
  entries. `legacy_callback_alias_present` reports only whether the unsupported
  `MCP_CALLBACK_ALLOWED_HOSTS` name has a value. It never enables that alias.
  New clients should use `callback_setting_name` (the fixed correct name for
  this channel) and `wrong_callback_setting_present`. Established Lark/QQ use
  `MCP_CALLBACK_ALLOWED_HOSTS`; the six generic providers use `CALLBACK_HOSTS`.
  Reporting the other name never accepts it or migrates the configuration.
- `reply_work`: complete persisted `pending`, `processing` and `uncertain`
  reply counts. The existing ten-item pending-reference list is not an outbox
  total and cannot establish that an upgrade or rollback is safe.
  The established Lark/QQ adapter counts all non-event jobs and Feishu's
  separate feedback queue. An already displayed `active` indicator is excluded;
  it counts only when source state and protected indicator/card flags require
  a new mutation or terminal cleanup. A leased `working` row counts as processing;
  an expired working lease or uncertain row counts as uncertain. Only counts are
  returned, never private flag values, card references, identities or text.
- `media_limits`: `read_bytes`, `reply_bytes`, `mcp_body_bytes` and
  `tunnel_envelope_bytes`; these describe byte budgets, not provider connectivity.
- `media_readiness`: optional booleans `reply_publisher_configured` and
  `reply_publisher_required`, projected only from corresponding boolean
  `status().mediaPublisherConfigured` / `mediaPublisherRequired`. No URL or key is
  exposed; unknown observations are omitted.
- `reply_capabilities`: emitted only when channel metadata explicitly declares
  `nativeMaxReplyText` and `longReplyMode`. It contains `max_text_chars`,
  `native_text_chars` and `long_reply_mode` (`file`, `chunks` or `none`). Providers
  own the safe single-operation long-reply behavior; core does not truncate or
  blindly retry text as a second media reply after an uncertain send.

`subscription_diagnostics` retains only existing records, at most five, with
time, stage, RPC code, fixed reason and hostname. No records means the failure
cannot be reconstructed. Status reads do not approve hosts, contact callbacks,
create/renew subscriptions or mutate private configuration. Subscription expiry
does not grant the bridge authority to renew a host-owned subscription.

Provider adapters extending existing status tools use `runtimeStatusProperties`,
`projectRuntimeStatus` and `optionalStatusSchemaMatch` from `channels/status.js`.
Unknown observations remain absent. `trackSubscriptionAttempt` records only
actual operations with fixed stage/code/reason/hostname; diagnostic storage
failures cannot change the subscription result. The established Lark/QQ store
layout is inspected centrally by `channels/legacy-status.js`; its snapshot is
read-only, principal-bound and contains no callback, key or identity values.
For the established Lark/QQ gateway lifecycle, a missing/expired subscription is
reported before a disconnected gateway: those gateways intentionally wait for
subscription authorization. The underlying observed gateway boolean is unchanged.

## Subscription diagnosis

The setup tool returns the last five `subscription_diagnostics` records. They
contain only UTC time, a fixed phase/reason, RPC code and validated hostname.
They are stored in encrypted metadata with the existing storage key. Empty
history means no usable stored record; it does not establish whether a request
arrived, and cannot reconstruct old failures. Never retain callback paths, signing keys, identity or provider
exception text. Generic channels use `CALLBACK_HOSTS`; legacy QQ/Lark still use
`MCP_CALLBACK_ALLOWED_HOSTS`. An incorrect-only alias is rejected explicitly.

## Owner proactive text and saved reminders

The optional `sendOwnerMessage({text,idempotencyKey,authorize})` provider method
sends to the credential-bound owner private chat, without a source message,
reply token, caller-supplied recipient or extended passive reply deadline.
`authorize()` must run synchronously immediately before each mutation, including
after token acquisition. Never retry a mutation or use a fallback recipient.
Only the original live standard Tunnel mode may enable `DOT_BRIDGE_OUTBOUND=owner-text`.
The default is disabled. Provider enrollment factories must not expose this method.

`channels/outbound.js` owns the closed MCP schemas, encrypted durable queue,
daily, weekly, weekday and fixed-interval recurrence, versioned edits, pause,
resume, cancellation, bounded execution and restart recovery. Each backend uses its existing private SQLite connection and encryption
key; no separate account, database, callback or model API is provisioned.
Native legacy backends bind the same engine to their existing vault, rather than
forking this implementation. An in-flight send on restart becomes uncertain;
recurring schedules also pause on uncertainty. The engine retains deduplication
tombstones, purges terminal text after seven days, and bounds saved tasks.

Providers currently implemented: Lark, QQ, Weixin, Telegram, Discord, DingTalk, WeCom and LINE.
QQ uses the C2C proactive HTTP form without msg_id or event_id. Application
eligibility and platform quota still require operator verification; local opt-in
does not verify either. Weixin sends an independent request without `context_token`;
verify account acceptance and actual receipt before relying on it. An explicit
nonzero business response becomes rejected; a missing ACK remains uncertain.
A source context is never reused as general proactive authority. Incoming event tasks remain
separate from saved schedules. Fixed literal text is scheduled by the bridge;
future model-generated work requires an actual saved task on the original dot.

An adapter may throw `OutboundRejection` with a fixed permission, quota, or generic
rejection reason only after an explicit provider rejection. Core persists a
`rejected` result and pauses recurring work. After explicit owner confirmation,
`retry_<channel>_outbound` can retry a rejected one-time send with its
`outbound_id`, current `expected_revision` and `confirm=true`. Recurring work
uses the schedule edit and resume flow. Ambiguous responses, 5xx, timeouts
and arbitrary exceptions remain `uncertain` and cannot be retried. The engine
stores only sanitized reasons and keeps terminal text for seven days.


## Optional shared interaction hooks

A component opts into shared tooling through immutable `channel.experience` metadata. `streaming` declares actual editable native replies; `groups` declares implemented group/topic normalization. Production credentials and protected policy still govern which sources are accepted. Legacy owner message references retain their existing hashes. Group references include the conversation and topic, avoiding Telegram's per-chat message-ID collisions.

`interaction` is the validated protected policy, not message-controlled configuration. Providers may add `chatType`, `threadId`, `botMentioned`, `forwarded`, and bounded `quote: {text,truncated?}` to normalized messages. Verify mentions with official event fields, not matching a display name in text. Put actual private thread/recipient references in encrypted `replyContext`. Core independently rechecks the route before reads and writes.

Optional provider hooks are `setFeedback({message,active,reference,authorize})`, `setTyping({message,active,authorize})`, `sendProgress({message,text,format?,reference,final?,idempotencyKey,authorize})`, and `finishProgress({message,reference,cancelled,authorize})`. Native progress references remain encrypted. A known reference is edited; an ambiguous create is never repeated. Core leases typing to actual message reads/begin calls and generated progress, cleans terminal feedback and records unknown finalizations.

For native long text, `planTextReply(text)` returns at most 50 bounded `{text,format}` records; `format` is `text` or provider-generated safe `html`. `sendTextPart` re-derives its recipient from the stored source. Core persists plans, processing markers and each positive acknowledgement. A crash or error during one part remains uncertain and blocks replay. No caller can supply a recipient or arbitrary markup mode through the public final-reply tool.

The shared context tool reads only preceding accepted rows in the same source conversation/topic and configured sender scope. It has independent message and text budgets, and never serializes private references, media Base64 or sender identities. Quotations and prior answers remain data. The original hosted dot's memory is managed by its platform; group-task instructions must forbid disclosing private memory.

Owner IM maintenance has a separate encrypted durable control outbox. Exact direct-owner text commands can inspect state and cancel unsent bridge replies without invoking the model. Forwarded messages and group participants cannot grant management authority. Inflight/uncertain outcomes are retained. Existing Lark/QQ stores use the shared legacy adapter without replacing subscriptions or databases. Hosted-dot pause/reset/approval capabilities remain unavailable until an official interface for the existing dot is established.


Final reply status is a delivery state: `none` remains `none` during an active typing/processing lease. Only an actual final outbox send reports `processing`; an ambiguous native progress write reports `uncertain`. `begin`/`append` may report the separate processing lifecycle without suppressing the current task's final reply.

Providers with a native processing card or stream may implement `beginProgress` together with `sendProgress` and `finishProgress`. The processing cue is stored separately from model-generated text. Its unknown acknowledgement blocks final sends until reviewed. Media replacement closes the processing cue before delivering the one final attachment.

`SourceSpeech` synthesizes locally with bounded stdin/PCM pipes and the protected audio lock. Server-produced voice metadata includes actual duration, waveform and encoded-byte checksum. Public media tools cannot supply it. A provider may render this trusted result as a native voice attachment. General uploaded audio retains its established attachment behavior.

`ConversationQueue` and `LegacyConversationQueue` preserve source records, original subscription generations and one durable anchor. Mutations of a merged child are refused. New media kinds are declared per adapter; `video` and `sticker` are passed as bounded resources. Telegram implements native video/sticker sends; Discord sends sticker images as attachments and refreshes the verified original message before reading its CDN resource.
