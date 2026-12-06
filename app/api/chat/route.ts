import { handleChatRequest } from "@/lib/chat";
import {
  createRateLimiter,
  guardRequest,
  parseRateLimit,
} from "@/lib/request-guard";

export const runtime = "nodejs";
// No `dynamic = "force-dynamic"`: with cacheComponents enabled that segment
// config is replaced by Cache Components, and POST handlers are never cached.

// In-memory and per instance: see lib/request-guard.ts for the limits of this.
const limiter = createRateLimiter({
  limit: parseRateLimit(process.env.RATE_LIMIT_PER_MINUTE),
  windowMs: 60_000,
});

export async function POST(
  request: Request,
): Promise<Response> {
  const rejected = guardRequest(request, limiter);

  if (rejected) {
    return rejected;
  }

  return handleChatRequest(request);
}
