/**
 * Server-side proxy for the indexer off-ramp read API (issue #772).
 *
 * The browser never talks to the indexer directly: like the webhooks and
 * stream-history routes, the Next.js BFF forwards to `INDEXER_URL`
 * (default http://localhost:8787) so the indexer stays off the public
 * internet and, when API keys are enabled, the `streams:read` key the
 * reads require (`INDEXER_API_KEY`) stays server-side — end users never
 * see it (docs/OFFRAMP.md). Reads only: registering a tracker or
 * supplying a SEP-10 token is an operator act and is deliberately not
 * proxied here.
 *
 * Server-only: import from route handlers, never from client components.
 */

const ACCOUNT_RE = /^[GM][A-Z2-7]{55}$/;
const DOMAIN_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const TX_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

export interface OfframpProxyEnv {
  INDEXER_URL?: string;
  INDEXER_API_KEY?: string;
  [key: string]: string | undefined;
}

function indexerBase(env: OfframpProxyEnv): string {
  return (env.INDEXER_URL || "http://localhost:8787").replace(/\/$/, "");
}

function indexerHeaders(env: OfframpProxyEnv): Record<string, string> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (env.INDEXER_API_KEY) headers["x-api-key"] = env.INDEXER_API_KEY;
  return headers;
}

async function forward(
  env: OfframpProxyEnv,
  path: string,
  fetchFn: typeof fetch,
  signal?: AbortSignal,
): Promise<Response> {
  let upstream: Response;
  try {
    upstream = await fetchFn(`${indexerBase(env)}${path}`, {
      method: "GET",
      headers: indexerHeaders(env),
      cache: "no-store",
      signal,
    });
  } catch {
    return Response.json(
      { error: "Off-ramp status indexer is unavailable" },
      { status: 502 },
    );
  }
  const body = await upstream.text();
  return new Response(body, {
    status: upstream.status,
    headers: { "Content-Type": "application/json" },
  });
}

function badRequest(error: string): Response {
  return Response.json({ error }, { status: 400 });
}

/** GET /api/offramp/trackers?account= — list one account's trackers. */
export async function proxyOfframpTrackerList(
  request: Request,
  env: OfframpProxyEnv = process.env,
  fetchFn: typeof fetch = fetch,
): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const account = params.get("account") ?? "";
  if (!ACCOUNT_RE.test(account)) {
    return badRequest("account must be a Stellar G…/M… address");
  }
  const limitRaw = params.get("limit");
  const limit =
    limitRaw !== null && /^\d+$/.test(limitRaw)
      ? Math.min(500, Math.max(1, Number(limitRaw)))
      : 50;
  const path =
    `/api/offramp/trackers?account=${encodeURIComponent(account)}` +
    `&limit=${limit}`;
  return forward(env, path, fetchFn, request.signal);
}

/** GET /api/offramp/trackers/:anchorDomain/:anchorTxId?account= — timeline. */
export async function proxyOfframpTimeline(
  request: Request,
  anchorDomain: string,
  anchorTxId: string,
  env: OfframpProxyEnv = process.env,
  fetchFn: typeof fetch = fetch,
): Promise<Response> {
  const domain = anchorDomain.trim().toLowerCase();
  if (!DOMAIN_RE.test(domain)) {
    return badRequest("anchor_domain is not a hostname");
  }
  if (!TX_ID_RE.test(anchorTxId)) {
    return badRequest("anchor_tx_id must be 1-128 chars of [A-Za-z0-9._-]");
  }
  const account = new URL(request.url).searchParams.get("account") ?? "";
  if (!ACCOUNT_RE.test(account)) {
    return badRequest("account must be a Stellar G…/M… address");
  }
  const path =
    `/api/offramp/trackers/${encodeURIComponent(domain)}` +
    `/${encodeURIComponent(anchorTxId)}?account=${encodeURIComponent(account)}`;
  return forward(env, path, fetchFn, request.signal);
}
