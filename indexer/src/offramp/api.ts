import type express from "express";
import { sanitizeError } from "../privacy.js";
import type { InMemorySep10TokenVault } from "./poller.js";
import {
  OfframpValidationError,
  offrampHistoryView,
  offrampTrackerView,
  validateOfframpKey,
  validateTransferServer,
  type OfframpStore,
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
 */

export interface OfframpApiConfig {
  store: OfframpStore;
  vault: InMemorySep10TokenVault;
  /** Lifetime cap applied at registration; default 30 days. */
  lifetimeMs?: number;
  /** Local-development anchors only; off unless an operator enables it. */
  allowHttpTransferServer?: boolean;
  now?: () => number;
}

export const DEFAULT_OFFRAMP_LIFETIME_MS = 30 * 24 * 60 * 60_000;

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

  const handle =
    (fn: (req: express.Request, res: express.Response) => void) =>
    (req: express.Request, res: express.Response): void => {
      try {
        fn(req, res);
      } catch (error) {
        if (error instanceof OfframpValidationError) {
          res.status(400).json({ error: error.message, code: error.code });
          return;
        }
        res.status(500).json({ error: sanitizeError(error), code: "internal_error" });
      }
    };

  // POST /api/offramp/trackers — register/revive tracking for one anchor tx.
  app.post(
    "/api/offramp/trackers",
    handle((req, res) => {
      const body = bodyObject(req);
      const key = validateOfframpKey({
        anchorDomain: String(body.anchor_domain ?? ""),
        anchorTxId: String(body.anchor_tx_id ?? ""),
        account: String(body.account ?? ""),
      });
      const transferServer = validateTransferServer(
        String(body.transfer_server ?? ""),
        key.anchorDomain,
        { allowHttp: config.allowHttpTransferServer },
      );
      const assetCode = optionalString(body.asset_code, "asset_code", 32);
      const streamId = optionalString(body.stream_id, "stream_id", 32);
      if (streamId !== null && !/^\d+$/.test(streamId)) {
        throw new OfframpValidationError("stream_id must be an unsigned integer");
      }
      // Validate the token before writing anything, so a bad token does
      // not leave a half-registered tracker behind. The vault is the
      // token's only destination; it is not part of the stored record
      // or the response.
      const token = optionalString(body.sep10_token, "sep10_token", 8192);
      const nowMs = now();
      let tokenExpiresAtMs: number | null = null;
      if (token !== null) tokenExpiresAtMs = config.vault.set(key, token, nowMs);

      const { tracker, created } = config.store.register({
        ...key,
        transferServer,
        assetCode,
        streamId,
        // Tenant comes from the API-key principal when enforcement is on,
        // never from the request body.
        tenantId: req.apiKeyPrincipal?.tenantId ?? "",
        nowMs,
        lifetimeMs,
      });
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
      const existing = config.store.get(key);
      if (!existing) {
        res.status(404).json({ error: "off-ramp tracker not found", code: "not_found" });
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
  app.get(
    "/api/offramp/trackers",
    handle((req, res) => {
      const account = typeof req.query.account === "string" ? req.query.account : undefined;
      const anchorDomain =
        typeof req.query.anchor_domain === "string" ? req.query.anchor_domain : undefined;
      const limitRaw = Number(req.query.limit ?? 50);
      const limit = Number.isInteger(limitRaw) && limitRaw >= 1 && limitRaw <= 500 ? limitRaw : 50;
      const trackers = config.store.list({ account, anchorDomain, limit });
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
      const tracker = config.store.get(key);
      if (!tracker) {
        res.status(404).json({ error: "off-ramp tracker not found", code: "not_found" });
        return;
      }
      res.json({
        ...offrampTrackerView(tracker),
        history: config.store.history(key).map(offrampHistoryView),
      });
    }),
  );
}
