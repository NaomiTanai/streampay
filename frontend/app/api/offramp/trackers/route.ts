import { proxyOfframpTrackerList } from "@/lib/offramp-indexer-proxy";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Off-ramp tracker list proxy (#772): forwards
 * `GET /api/offramp/trackers?account=` to the indexer, holding
 * `INDEXER_URL` / `INDEXER_API_KEY` server-side. See
 * `lib/offramp-indexer-proxy`.
 */
export async function GET(request: Request) {
  return proxyOfframpTrackerList(request);
}
