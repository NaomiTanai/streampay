import type express from "express";
import { sanitizeError } from "../privacy.js";
import type { DnsLookupFunction } from "../webhooks/ssrf.js";
import type { InMemorySep10TokenVault } from "./poller.js";
import {
  OfframpOwnershipError,
  OfframpValidationError,
  assertTransferServerResolvesPublic,
  offrampHistoryView,
  offrampTrackerView,
  validateOfframpKey,
  validateTransferServer,
  type OfframpKey,
  type OfframpStore,
  type OfframpTracker,
} from "./store.js";

/**
 * Off-ramp status tracking API (issue #772).
 *
 * Registration is how a client that just started a SEP-24 withdrawal
 * tells the indexer "watch this anchor transaction for me". It is not
 * initiation: no quote, no withdrawal, no KYC or bank data crosses this
 * API — only the anchor domain, transaction id, account, transfer
 * server, and optionally the client's SEP-10 token, which is handed
 * straight to the in-memory vault and never stored or echoed back
 * (see poller.ts for the trade-off). Reads return one coherent
 * timeline: current normalised + raw status, poll state, and the
 * append-only history.
 *
 * Ownership (maintainer review, PR #958): every endpoint is scoped to
 * the caller's tenant. The tenant comes from the API-key principal
 * (`req.apiKeyPrincipal`, set by the apikeys middleware) — never from
 * the request body. A tracker is readable/writable only by the tenant
 * that registered it; another tenant's tracker reads as 404, the same
 * as a missing one, so existence cannot be enumerated across tenants,
 * and list is filtered to the caller's tenant in the query. When API-key
 * enforcement is off there is no principal: the caller tenant is the
 * empty tenant, which owns only trackers registered the same way, so
 * toggling enforcement off cannot expose or hijack a tenant-owned
 * tracker (and an authenticated tenant cannot claim an unowned one —
 * such trackers stay inaccessible until re-registered under a fresh
 * key once enforcement is on; see docs/OFFRAMP.md). A supplied
 * `stream_id` must name an indexed stream whose sender or recipient is
 * the tracker's account, and a supplied SEP-10 token whose `sub` names
 * a different account is refused (poller.ts vault). There is no
 * tenant↔account binding elsewhere in the indexer to check against;
 * the account-level proof remains the anchor verifying the SEP-10
 * token on poll.
 *
 * SSRF: the transfer server is validated at registration (https pinned
 * to the anchor domain, no credentials, no private/local literal or
 * hostname — store.ts) and its hostname must resolve only to public
 * addresses before anything is stored or any token vaulted. The poller
 * re-checks before every fetch and never follows redirects.
 */

export interface OfframpApiConfig {
  store: OfframpStore;
  vault: InMemorySep10TokenVault;
  /** Lifetime cap applied at registration; default 30 days. */
  lifetimeMs?: number;
  /** Local-development anchors only; off unless an operator enables it. */
  allowHttpTransferServer?: boolean;
  /** Injectable DNS resolver for the transfer-server SSRF check (tests). */
  dnsLookup?: DnsLookupFunction;
  /**
   * Indexed-stream lookup for `stream_id` ownership verification: the
   * stream's parties, or undefined when the indexer has no such stream.
   * Wired from `StreamStore.getStream` in createApp. When unset, a
   * supplied `stream_id` cannot be verified and is refused.
   */
  streamLookup?: (
    streamId: string,
  ) => { sender: string | null; recipient: string | null } | undefined;
  now?: () => number;
}

export const DEFAULT_OFFRAMP_LIFETIME_MS = 30 * 24 * 60 * 60_000;

class OfframpHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "OfframpHttpError";
  }
}

function bodyObject(req: express.Request): Record<string, unknown> {
  return req.body !== null && typeof req.body === "object"
    ? (req.body as Record<string, unknown>)
    : {};
}

function optionalString(value: unknown, field: string, max = 128): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.length > max) {
    throw new OfframpValidationError(`${field} must be a string of at most ${max} chars`);
  }
  return value;
}

export function registerOfframpRoutes(app: express.Express, config: OfframpApiConfig): void {
  const now = config.now ?? Date.now;
  const lifetimeMs = config.lifetimeMs ?? DEFAULT_OFFRAMP_LIFETIME_MS;

  /** The owning tenant for this caller; "" when enforcement is off. */
  const callerTenant = (req: express.Request): string =>
    req.apiKeyPrincipal?.tenantId ?? "";

  const notFound = (res: express.Response): void => {
    res.status(404).json({ error: "off-ramp tracker not found", code: "not_found" });
  };

  /**
   * The tracker for `key` if the caller owns it, else undefined — a
   * cross-tenant tracker is indistinguishable from a missing one.
   */
  const ownedTracker = (
    req: express.Request,
    key: OfframpKey,
  ): OfframpTracker | undefined => {
    const tracker = config.store.get(key);
    return tracker && tracker.tenantId === callerTenant(req) ? tracker : undefined;
  };

  const handle =
    (fn: (req: express.Request, res: express.Response) => void | Promise<void>) =>
    (req: express.Request, res: express.Response): void => {
      void (async () => {
        try {
          await fn(req, res);
        } catch (error) {
          if (res.headersSent) return;
          if (error instanceof OfframpOwnershipError) {
            notFound(res);
            return;
          }
          if (error instanceof OfframpHttpError) {
            res.status(error.status).json({ error: error.message, code: error.code });
            return;
          }
          if (error instanceof OfframpValidationError) {
            res.status(400).json({ error: error.message, code: error.code });
            return;
          }
          res.status(500).json({ error: sanitizeError(error), code: "internal_error" });
        }
      })();
    };

  // POST /api/offramp/trackers — register/revive tracking for one anchor tx.
  app.post(
    "/api/offramp/trackers",
    handle(async (req, res) => {
      const body = bodyObject(req);
      const key = validateOfframpKey({
        anchorDomain: String(body.anchor_domain ?? ""),
        anchorTxId: String(body.anchor_tx_id ?? ""),
        account: String(body.account ?? ""),
      });
      // Ownership first: reviving another tenant's tracker is a 404
      // before any other validation, and in particular before a supplied
      // token could reach the vault under the victim's key.
      const tenantId = callerTenant(req);
      const existing = config.store.get(key);
      if (existing && existing.tenantId !== tenantId) {
        notFound(res);
        return;
      }
      const transferServer = validateTransferServer(
        String(body.transfer_server ?? ""),
        key.anchorDomain,
        { allowHttp: config.allowHttpTransferServer },
      );
      const assetCode = optionalString(body.asset_code, "asset_code", 32);
      const streamId = optionalString(body.stream_id, "stream_id", 32);
      if (streamId !== null) {
        if (!/^\d+$/.test(streamId)) {
          throw new OfframpValidationError("stream_id must be an unsigned integer");
        }
        // Stream ownership: the account must be a party to the named
        // stream in the indexer's own data. An unknown stream cannot be
        // verified (not yet indexed, or not real) and is refused rather
        // than trusted — omit stream_id or retry once it is indexed.
        const stream = config.streamLookup?.(streamId);
        if (!stream) {
          throw new OfframpHttpError(
            404,
            "stream_not_found",
            "stream_id does not name an indexed stream",
          );
        }
        if (stream.sender !== key.account && stream.recipient !== key.account) {
          throw new OfframpHttpError(
            403,
            "stream_account_mismatch",
            "account is neither the sender nor the recipient of stream_id",
          );
        }
      }
      // Validate the token before writing anything, so a bad token does
      // not leave a half-registered tracker behind. The vault is the
      // token's only destination; it is not part of the stored record
      // or the response.
      const token = optionalString(body.sep10_token, "sep10_token", 8192);
      const nowMs = now();
      const tokenExpiresAtMs =
        token === null ? null : config.vault.validate(key, token, nowMs);
      // SSRF: the transfer-server hostname must resolve only to public
      // addresses before the tracker (or token) is accepted.
      await assertTransferServerResolvesPublic(transferServer, config.dnsLookup);

      const { tracker, created } = config.store.register({
        ...key,
        transferServer,
        assetCode,
        streamId,
        // Tenant comes from the API-key principal when enforcement is on,
        // never from the request body.
        tenantId,
        nowMs,
        lifetimeMs,
      });
      // Vault only after the tracker write succeeds; no await between
      // the two, so the poller cannot observe one without the other.
      if (token !== null) config.vault.set(key, token, nowMs);
      res.status(created ? 201 : 200).json({
        ...offrampTrackerView(tracker),
        sep10_token_accepted: token !== null,
        sep10_token_expires_at:
          tokenExpiresAtMs === null ? null : new Date(tokenExpiresAtMs).toISOString(),
      });
    }),
  );

  // POST /api/offramp/trackers/:anchorDomain/:anchorTxId/token
  // Re-supply a SEP-10 token (after expiry/restart) without re-registering.
  app.post(
    "/api/offramp/trackers/:anchorDomain/:anchorTxId/token",
    handle((req, res) => {
      const body = bodyObject(req);
      const key = validateOfframpKey({
        anchorDomain: String(req.params.anchorDomain ?? ""),
        anchorTxId: String(req.params.anchorTxId ?? ""),
        account: String(body.account ?? ""),
      });
      const existing = ownedTracker(req, key);
      if (!existing) {
        notFound(res);
        return;
      }
      const token = optionalString(body.sep10_token, "sep10_token", 8192);
      if (token === null) throw new OfframpValidationError("sep10_token is required");
      const nowMs = now();
      const expiresAtMs = config.vault.set(key, token, nowMs);
      const tracker = config.store.markAuthSupplied(key, nowMs) ?? existing;
      res.json({
        ...offrampTrackerView(tracker),
        sep10_token_accepted: true,
        sep10_token_expires_at: new Date(expiresAtMs).toISOString(),
      });
    }),
  );

  // GET /api/offramp/trackers?account=&anchor_domain=&limit=
  // Scoped to the caller's tenant; other tenants' trackers never list.
  app.get(
    "/api/offramp/trackers",
    handle((req, res) => {
      const account = typeof req.query.account === "string" ? req.query.account : undefined;
      const anchorDomain =
        typeof req.query.anchor_domain === "string" ? req.query.anchor_domain : undefined;
      const limitRaw = Number(req.query.limit ?? 50);
      const limit = Number.isInteger(limitRaw) && limitRaw >= 1 && limitRaw <= 500 ? limitRaw : 50;
      const trackers = config.store.list({
        account,
        anchorDomain,
        tenantId: callerTenant(req),
        limit,
      });
      res.json({ trackers: trackers.map(offrampTrackerView) });
    }),
  );

  // GET /api/offramp/trackers/:anchorDomain/:anchorTxId?account=
  // The coherent timeline: current state plus append-only history.
  app.get(
    "/api/offramp/trackers/:anchorDomain/:anchorTxId",
    handle((req, res) => {
      const key = validateOfframpKey({
        anchorDomain: String(req.params.anchorDomain ?? ""),
        anchorTxId: String(req.params.anchorTxId ?? ""),
        account: String(req.query.account ?? ""),
      });
      const tracker = ownedTracker(req, key);
      if (!tracker) {
        notFound(res);
        return;
      }
      res.json({
        ...offrampTrackerView(tracker),
        history: config.store.history(key).map(offrampHistoryView),
      });
    }),
  );
}
