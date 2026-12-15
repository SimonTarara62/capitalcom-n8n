# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.3.3] - 2026-12-15

### Changed

- Trigger: **Emit All Messages** is now an option under **Options**. Workflows saved with an
  earlier version keep their setting, also while the option is not listed under Options. To
  change it in such a workflow, add the option under Options; its value then applies.
- Trigger: **Stream** and **Resolutions** are marked as required. Both keep their defaults.
- Trigger: a candle stream needs at least one resolution. Until now an emptied **Resolutions**
  field was sent as it was, and the broker answered with `MINUTE` candles. n8n now reports the
  empty field as required, and the trigger does not start: enter `MINUTE` to keep what the
  workflow did before.

### Internal

- `npm run scan` runs n8n's scanner on the local package; CI runs it, and publishing waits for it.

## [0.3.2] - 2026-12-13

Follows the Capital.com Open API documentation changes of November and December 2026. No
endpoint or field changed; the limits and disconnect rules are now stated precisely, and
the node follows them.

### Fixed

- **Trigger: ping every 60 seconds** instead of every 8 minutes. The server closes a
  connection after 5 minutes without messages, so on a quiet or closed market the trigger
  reconnected every 5 minutes.
- **Trigger: new login after a revoked session.** When the server closes the stream with
  code `1008` (`session revoked`) or answers with `error.invalid.session.token`, the trigger
  logs in again before reconnecting instead of reusing the cached session until it expired.
  If the new session is revoked again straight away, the pause between attempts keeps
  growing, so the login allowance is not used up.
- **HTTP 401 on a request that is not a GET** now gets one new login and one retry, like a
  GET — but only on the account the request was sent on. A new session starts on the default
  account, so the node selects the previous account again and reads it back; if that cannot
  be done or confirmed, the request is not sent again. A retried order never lands on
  another account. GET requests get the same account check. HTTP 403 is not retried for
  requests that change something.
- **Requests wait while a login is in flight**, and requests that fail together share one
  new session instead of each logging in.
- **Rate limit (HTTP 429, `error.too-many.requests`)**: the message now names the broker's
  rate limit. Such a request is never sent again automatically. For calls that open, close,
  amend or cancel, the message says the request may already have been processed and to
  check positions and orders first.
- **Login failures** keep the HTTP status and the broker's code in the message
  (`Login failed: 401 (error.invalid.details)`); `error.invalid.api.key` adds that the key
  does not exist or is paused and that a rejected key is not checked again for up to a
  minute. A rate-limited login is reported as a rate limit, not as wrong credentials.
- **Market → Get Sentiment and Market → Search by EPICs** split lists of more than 50 items
  into requests of 50 and merge the answers, instead of the broker's
  `error.too-many.epics`.
- **Market → Search by EPICs with Simplify on** returned an empty list: the broker answers a
  lookup by EPIC under `marketDetails`, which Simplify did not read. The looked-up markets
  are now returned in the simplified shape, all of them (Limit bounds a search by term).
- **Wait for Confirmation** on Position → Open and Order → Create: when the order was sent
  but its confirmation cannot be read, the result keeps the `dealReference` and carries
  `confirmation.status` `UNKNOWN` with an explanation, instead of an error that hid the
  order.

### Changed

- **The account chosen with Session → Switch Account is remembered across logins.** A new
  session starts on the default account; until now every later request silently went there
  once the session had expired. The node now selects the chosen account again after each new
  login and reads it back before sending anything. If that fails, requests are refused with
  an authentication failure instead of running on the default account. The choice is kept
  per workflow. Workflows that never use Switch Account behave as before. The trigger's
  login restores the chosen account too, but still connects when the broker refuses it.
- **Switch Account runs one at a time with logins**: requests that arrive while it is in
  flight wait for it and then go out on the account that is selected afterwards. If the
  cached session has ended at the broker, Switch Account logs in once and switches on the
  new session. After an answer that leaves the outcome open (no answer, HTTP 5xx or 429),
  the account chosen before is selected again and read back from the broker before the next
  request.
- **Switch Account to the account that is already active** returns
  `{ accountId, alreadyActive: true }` instead of the broker's
  `error.not-different.accountId`.
- Authentication error messages now read `Authentication failed: 401 (<broker code>)`.

### Documentation

- README: new **Limits and disconnects** section — the login limit of 20 per 5 minutes per
  API key (shared by everything that uses the key), amends of pending orders counting
  against the hourly order limit on live and demo, and the stream's disconnect rules.
- Known limitation, documented: switching the account in the same workflow removes the
  trigger's subscriptions without any message from the server, which the trigger cannot
  detect.

## [0.3.1] - 2026-09-20

### Changed

- `author.email` now uses a deliverable address so the n8n Creator Portal can send its
  ownership-verification token. The previous GitHub `noreply` alias cannot receive mail.
  This address was already published in the package's npm maintainer record.

## [0.3.0] - 2026-09-20 — Beta

### Breaking changes

- **Node.js 24 is now required** (`engines.node >= 24.0.0`), matching n8n's own
  requirement.
- The **Watchlist** and **Account** ID fields are now resource locators — pick from a
  live list or enter an ID manually. Saved workflows may need these fields re-selected.
- The new **Simplify** option defaults to **on**, following n8n's convention. Positions,
  Working Orders, Market search/get and Transaction History now return a simplified
  response unless you switch Simplify off.

### Changed

- **Zero runtime dependencies.** The `ws` package is gone and `package.json` no longer
  has a `dependencies` key at all — the WebSocket Trigger now uses Node's native
  `WebSocket`. Capital.com authenticates every stream message, not just the handshake,
  so no connection headers are needed. Validated live: a 16-minute soak against the
  Capital.com demo API streamed 2,432 BTCUSD quotes, survived the connection's 8-minute
  keep-alive ping, and reconnected cleanly after a forced disconnect.

### Fixed

- Trigger teardown is now deterministic: an `AbortController` owns the socket, the ping
  loop and the reconnect backoff, so deactivating a workflow can no longer leave a live
  broker connection running.
- Socket errors now report the underlying cause, and close events log their code and
  reason.
- Errors now say what happened and which field to change. Tripping your own **Max Size
  Guard** or **Allowed EPICs** list is reported as a configuration issue rather than as
  a broker API failure, which is what previously happened.

### UX

- Listing operations are named **Get Many** instead of *List*. Internal operation values
  are unchanged, so existing workflows keep working.
- Delete-shaped operations now return `{ "deleted": true }`. Closing a position also
  keeps the response body, because it carries the `dealReference` needed for
  confirmation polling.
- Actionable `NodeOperationError` messages throughout, instead of raw API errors.
- Themed light/dark icon variants for both nodes and the credential.

### Packaging

- Releases are now published by GitHub Actions with an **npm provenance** attestation
  via OIDC trusted publishing. No publish tokens are used.
- `usableAsTool` is explicitly **`false`**. This node can place real orders, so it is
  not exposed to AI Agents by default.
- README screenshots are no longer bundled into the published package — it drops from
  ~897 kB to ~187 kB unpacked.

## [0.2.0] - 2026-07-02 — Beta

### Changed

- **Relicensed from Apache-2.0 to MIT** (© 2026 Simon Tarara). Removed the `NOTICE`
  file; its unofficial-affiliation clause now lives in `DISCLAIMER.md`.
- Repositioned from Alpha to **Beta**: stable and in real use; still `0.x` so node
  parameters may change between minor versions. Financial-risk and demo-first
  disclaimers unchanged.

### Added

- `DISCLAIMER.md` (unofficial + financial-risk + not-financial-advice).
- Importable example workflows under `examples/`.
- "Maintained & open to contributions" note; contributions are welcome.

## [0.1.1] - 2026-06-17 — Alpha

### Added

- "Unofficial" now appears in the node and credential names shown in the n8n editor
  (Capital.com (Unofficial), Capital.com (Unofficial) Trigger, Capital.com (Unofficial) API).
- A top-of-panel "unofficial — not affiliated with Capital.com" notice on the action node,
  the trigger node, and the credential, plus documentation links on both nodes.

## [0.1.0] - 2026-06-16 — Alpha

Initial public alpha. In active development — operations, parameters, and defaults may
change between `0.x` versions. Use a demo account.

### Added

- **Capital.com** action node with seven resources: Session, Market, Account, Watchlist,
  Position, Order, and Confirmation — full coverage of the Capital.com Open API request/response
  surface.
- **Capital.com Trigger** node streaming live Prices (quotes) and Candles (OHLC) over WebSocket,
  with keep-alive ping and automatic reconnect.
- **Capital.com API** credential (API key, identifier, password, demo/live) with a live login test.
- Trading safety controls as node parameters: **Dry Run** (defaults ON), **Max Size Guard**, and
  **Allowed EPICs**, enforced before any order is sent. **Preview** operations never send.
- Automatic session caching and refresh; client-side rate limiting; readable API error mapping.
