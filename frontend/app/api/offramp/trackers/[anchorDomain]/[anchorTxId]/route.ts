import { proxyOfframpTimeline } from "@/lib/offramp-indexer-proxy";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Off-ramp timeline proxy (#772): forwards
 * `GET /api/offramp/trackers/:anchorDomain/:anchorTxId?account=` to the
 * indexer, holding `INDEXER_URL` / `INDEXER_API_KEY` server-side. See
 * `lib/offramp-indexer-proxy`.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ anchorDomain: string; anchorTxId: string }> },
) {
  const { anchorDomain, anchorTxId } = await params;
  return proxyOfframpTimeline(request, anchorDomain, anchorTxId);
}
