# Off-Ramp Status Tracking (SEP-24)

Durable status tracking for anchor withdrawals (issue #772): a normalised
status model over SEP-24 states, disciplined polling, persistence in the
indexer, fan-out through the existing webhooks ([WEBHOOKS.md](WEBHOOKS.md)),
and one coherent timeline per withdrawal.

Scope boundaries, stated once: this tracks the *status* of a withdrawal the
client already started with an anchor. It does not initiate withdrawals,
quote rates, or track fiat beyond the anchor's reported status. StreamPay
never holds fiat, KYC data or bank details — the anchor does, and nothing in
this design changes that. It is anchor-agnostic (any SEP-24 anchor, no named
partner) and makes no contract change. For the end-to-end payout recipe see
[ANCHOR_OFFRAMP_RECIPE.md](ANCHOR_OFFRAMP_RECIPE.md).

## Status model

Every raw SEP-24 transaction status maps to one StreamPay state; the raw
value is always preserved next to it (`raw_status`), in history, API
responses and webhook payloads.

| SEP-24 raw status | StreamPay `status` | Terminal |
| --- | --- | --- |
| `incomplete` | `incomplete` | no |
| `pending_trust`, `pending_user`, `pending_customer_info_update`, `pending_transaction_info_update` | `awaiting_user_action` | no |
| `pending_user_transfer_start` | `awaiting_user_transfer` | no |
| `pending_user_transfer_complete`, `pending_anchor` | `pending_anchor` | no |
| `pending_stellar` | `pending_stellar` | no |
| `pending_external` | `pending_external` | no |
| `completed` | `completed` | yes |
| `refunded` | `refunded` | yes |
| `expired` | `expired` | yes |
| `error`, `no_market`, `too_small`, `too_large` | `failed` | yes |
| anything else (future SEP-24 states) | `unknown` | **no** |

An unrecognised status is safe by construction: non-terminal, raw value
preserved, polling continues. It never overwrites a known current state —
it is recorded in history with `note: "unrecognised_status"` and
`applied: false`. If nothing is known yet, it becomes current as `unknown`.

Separately, `poll_state` describes the tracker itself: `polling`,
`terminal`, `stale` (lifetime or consecutive-failure cap reached),
`not_found` (anchor 404 budget exhausted), `awaiting_auth` (see below).
`stale`/`not_found` are explicit end states, not silent abandonment: the
last known status stays visible and a webhook fires for the transition.

### Current-state rules

History is append-only; every distinct raw status the anchor reports gets a
row with the time it was observed. Current state is derived by these rules:

- The anchor is the source of truth: the latest applied observation is
  current, even if it regresses (e.g. `pending_external` →
  `pending_anchor`). Regressions are flagged (`regressed: true`), not hidden.
- A terminal state locks. Later observations are recorded with
  `note: "terminal_locked"`, `applied: false`, and never resurrect the tracker.
- An observation timestamped before the last applied one is recorded as
  `out_of_order_observation`, not applied.
- Re-observing the same raw status appends nothing and fires no webhook.
  This is what makes restart/downtime catch-up duplicate-free.

## Persistence

`indexer/src/offramp/store.ts`, following the indexer's existing store
patterns (SQLite, created in the `StreamStore` constructor):

- `offramp_trackers` — one row per **(anchor domain, anchor transaction id,
  account)**. All three parts are the key: two anchors may mint the same
  transaction id, and one anchor may reuse an id across accounts. Holds
  current status + raw status, poll state, `last_polled_at`, `next_poll_at`,
  failure/404 counters, lifetime cap (`expires_at`), and the transfer server.
- `offramp_status_history` — append-only transitions keyed by the same
  triple plus a per-tracker `seq`, with previous status/raw, `applied`,
  `regressed`, `note`, observed-at timestamp and the anchor's `updated_at`
  when it sends one.

There is deliberately **no column** for a SEP-10 token, KYC data, bank
details, amounts or fees. From the anchor's `/transaction` response only
`status` and `updated_at` are read; everything else an anchor includes
(amounts, external/bank references, …) is dropped at the poller boundary.

## SEP-10 auth: design and privacy trade-off

`GET /transaction` on most anchors requires the *user's* SEP-10 JWT, bound
to their account. The options:

1. **Persist the token server-side** — rejected. It would make the indexer a
   credential store for every off-ramping user; a database leak would hand
   out live anchor sessions.
2. **Client-assisted polling** — the browser polls the anchor with its own
   token and reports observations to the indexer. The server never holds a
   credential, but the recorded history and webhooks are then only as
   trustworthy as the reporting client, and tracking stops when the tab closes.
3. **Transient in-memory hand-off** — chosen. The client, which already
   holds the token from the interactive flow, passes it to the indexer at
   registration (or later via the token endpoint). It lives **only** in
   process memory (`InMemorySep10TokenVault`), capped at the token's own
   `exp`, and is dropped on terminal status, on auth rejection, and on
   restart. It is never written to disk, the database, a log, or an API
   response.

The cost of (3) is explicit: after a restart or token expiry, polling
pauses in `awaiting_auth` — visible in the API, the timeline UI, and a
webhook — until the client re-supplies a token. The residual risk is a
live-process compromise exposing in-flight tokens until they expire; that
is bounded by SEP-10 token lifetimes and is the trade for server-side,
trustworthy, tab-independent tracking. Anchors that allow anonymous
`/transaction` reads need no token at all; the poller tries without one
until an anchor answers 401/403.

## Polling discipline

`indexer/src/offramp/poller.ts` polls due trackers sequentially, soonest
first, in bounded batches:

- Base interval 15s after registration or a status change, doubling per
  consecutive unchanged observation up to 15 minutes.
- Failures (5xx, network, invalid body) back off exponentially with ±20%
  jitter, capped at the same 15 minutes.
- **429**: `Retry-After` (delta-seconds or HTTP-date) is honoured — the
  next poll is never sooner than the anchor asked, clamped to 24h so a
  malformed header cannot park a tracker for a year.
- **404**: bounded budget (default 5, with back-off), then `not_found`.
- **401/403**: token dropped, tracker parks in `awaiting_auth`; no anchor
  traffic and no failure counting while parked.
- **Terminal status**: polling stops permanently; the token is dropped.
- **Caps**: a lifetime cap (default 30 days from registration) and a
  consecutive-failure cap (default 10) stop polling as explicit `stale`.
  Re-registering revives a `stale`/`not_found`/`awaiting_auth` tracker;
  a terminal one stays terminal.
- The transfer server is pinned at registration to https on the anchor
  domain or a subdomain, with no embedded credentials; every poll also
  passes the webhook SSRF guard (DNS must resolve to a public address),
  and redirects are never followed (a redirect could bounce the poller —
  and the user's token — to an unapproved host). Residual DNS-rebinding
  (TOCTOU) risk is the same as the webhook dispatcher's and is accepted
  on the same terms.

### SSRF guard

The transfer server is the one URL this API lets a caller point the
indexer at, so it is checked in layers, at registration **and** again
before every poll (a stored row predating the checks, or tampered with,
still cannot redirect polling):

- Scheme https only (see the `OFFRAMP_ALLOW_HTTP_TRANSFER_SERVER` note
  below), no embedded credentials, no query/fragment, host equal to the
  anchor domain or a subdomain of it.
- The anchor domain and transfer-server host must be public hostnames:
  `localhost`, `*.localhost`, `*.local`, `*.localdomain`, `*.internal`
  and `*.home.arpa` are rejected outright.
- IP-literal hosts are rejected in every encoding (dotted, decimal,
  octal, hex, shorthand, IPv6, IPv4-mapped IPv6). That covers loopback,
  RFC 1918 private, link-local including the `169.254.169.254` cloud
  metadata address, CGNAT `100.64.0.0/10`, `0.0.0.0/8`, multicast and
  reserved ranges, `::1`, `fe80::/10` and `fc00::/7` — and public
  literals too, since a literal is never the anchor domain.
- DNS: the hostname must resolve, and **every** resolved address must be
  public (the webhook dispatcher's guard, `validateWebhookUrl`).
  Registration fails closed on a private answer or an unresolvable host,
  before anything is stored or any token vaulted; the poller re-resolves
  before each fetch, so a name that later rebinds to a private address
  stops being polled (`last_error: "ssrf_blocked"`).
- Redirects are never followed: a 3xx from the anchor is a poll failure
  (`anchor_redirect_blocked`), so a `Location` header cannot bounce the
  poller or the user's token to an unapproved host.

`OFFRAMP_ALLOW_HTTP_TRANSFER_SERVER=1` relaxes the **scheme only** — it
never permits private, loopback, link-local/metadata or local-hostname
targets, at registration or at poll time. A local-dev anchor therefore
still needs a public hostname (e.g. a tunnel) even with the flag on;
there is deliberately no flag that points the poller at the internal
network.

## Webhooks

Transitions fan out through the existing dispatcher — same HMAC signing,
retry schedule and DLQ as every other event ([WEBHOOKS.md](WEBHOOKS.md)):

- `offramp_status_changed` — every applied transition, including tracker
  transitions into `stale`/`not_found`/`awaiting_auth` (payload `note`
  names the cause).
- `offramp_completed` — additionally, on reaching `completed`.
- `offramp_failed` — additionally, on reaching `failed`, `expired` or
  `refunded` (payload `status` distinguishes them).

Exactly once per transition per endpoint: the history write and webhook
queueing commit in one database transaction, the event id is derived
deterministically from (anchor domain, transaction id, account, history
`seq`, event name), and queueing dedupes on (endpoint, event id). A crash
before commit re-derives the same transition with the same id; a crash
after commit re-observes the same status, which is a heartbeat. Payloads
are status-only: anchor domain, transaction id, account, asset code,
stream id, status/raw status, previous status/raw, poll state, `seq`,
observed-at. No amounts, fees or bank references.

## API

Registration and token supply are mutating operator-surface routes (with
API keys enabled: `operator:admin`; the frontend proxy holds the key, end
users never see it). Reads require `streams:read` and are documented in
`indexer/openapi.json`.

**Ownership.** Every endpoint is scoped to the caller's tenant, taken
from the API-key principal — never from the request body. A tracker is
readable and writable only by the tenant that registered it:
cross-tenant get, token supply and register/revive all return the same
404 as a missing tracker (existence is not enumerable across tenants),
and list only ever returns the caller's own trackers. When API-key
enforcement is off there is no principal and the caller tenant is the
empty tenant, which owns only trackers registered the same way — so
toggling enforcement off cannot expose or hijack a tenant-owned tracker,
and an authenticated tenant cannot claim an unowned one. Trackers
created before enforcement was switched on therefore become inaccessible
under enforcement; they are not silently adopted by the first tenant to
ask. Two further bindings are checked at registration: a supplied
`stream_id` must name an indexed stream whose sender or recipient is the
tracker's account (unknown stream: 404 `stream_not_found`; account not a
party: 403 `stream_account_mismatch` — omit `stream_id` or retry once
the stream is indexed), and a supplied SEP-10 token whose `sub` names a
different account is refused. There is no tenant↔account binding
elsewhere in the indexer to check against; the account-level proof
remains the anchor verifying the SEP-10 token when the poller presents
it, and a token is only ever vaulted after the ownership checks pass.

- `POST /api/offramp/trackers` — register/revive:
  `{anchor_domain, anchor_tx_id, account, transfer_server, asset_code?,
  stream_id?, sep10_token?}`. The token goes to the in-memory vault only
  and is never echoed; the response reports `sep10_token_accepted` and its
  expiry. 201 on create, 200 on re-register, 404 when reviving another
  tenant's tracker, 400 when the transfer server fails the SSRF guard.
- `POST /api/offramp/trackers/:anchorDomain/:anchorTxId/token` —
  `{account, sep10_token}` re-supply after expiry/restart; resumes an
  `awaiting_auth` tracker immediately. 404 for another tenant's tracker.
- `GET /api/offramp/trackers?account=&anchor_domain=&limit=` — list,
  scoped to the caller's tenant.
- `GET /api/offramp/trackers/:anchorDomain/:anchorTxId?account=` — one
  coherent timeline: current state plus full append-only history. 404
  for another tenant's tracker.

The frontend timeline component is
`frontend/components/OfframpStatusTimeline.tsx` (types/labels/fetch helpers
in `frontend/lib/offramp-status.ts`). It is wired into the home page via
`frontend/components/OfframpStatusPanel.tsx`: for the connected wallet it
lists that account's trackers and renders each timeline, polling every
30s while a tracker is still being polled (never for
terminal/stale/auth-parked ones). The browser reads through same-origin
BFF proxy routes (`frontend/app/api/offramp/trackers/...`,
`frontend/lib/offramp-indexer-proxy.ts`) which forward to `INDEXER_URL`
(default `http://localhost:8787`) and present `INDEXER_API_KEY`
(`streams:read`) server-side when API keys are enabled; registration and
token supply are not proxied. It renders stale/auth-parked/not-found
states honestly and keeps not-applied observations visible.

## Configuration

| Env var | Default | Meaning |
| --- | --- | --- |
| `OFFRAMP_POLLING_ENABLED` | `1` | `0` disables the poller loop (API still serves). |
| `OFFRAMP_POLL_TICK_MS` | `5000` | How often due trackers are checked. |
| `OFFRAMP_BASE_POLL_MS` | `15000` | First interval / back-off base. |
| `OFFRAMP_MAX_POLL_MS` | `900000` | Interval and back-off ceiling. |
| `OFFRAMP_MAX_NOT_FOUND` | `5` | 404 budget before `not_found`. |
| `OFFRAMP_MAX_CONSECUTIVE_FAILURES` | `10` | Failure cap before `stale`. |
| `OFFRAMP_POLL_BATCH_SIZE` | `25` | Trackers per tick. |
| `OFFRAMP_LIFETIME_DAYS` | `30` | Lifetime cap from registration. |
| `OFFRAMP_ALLOW_HTTP_TRANSFER_SERVER` | unset | `1` allows http transfer servers (local dev anchors only). Scheme only: private/loopback/link-local/metadata targets and local hostnames stay blocked. |
