/**
 * lib/request-guard.ts
 *
 * Abuse protection for a $0 demonstration deployment.
 *
 * HONEST LIMITS: the rate limiter keeps its counters in process memory. On a
 * serverless host (for example Vercel) every instance has its own counters and
 * instances are recycled, so this slows down casual abuse and accidental loops
 * but is NOT a reliable global limit. The client address comes from
 * X-Forwarded-For / X-Real-IP, which are only trustworthy behind a proxy that
 * sets them. The Origin check blocks other websites from calling the endpoint
 * from a visitor's browser; it does not stop scripts that set their own headers.
 * For real protection, add authentication or a shared store (not free-tier).
 */

export interface RateLimiter {
  check(key: string): { ok: true } | { ok: false; retryAfterSeconds: number };
}

export function createRateLimiter(options: {
  limit: number;
  windowMs: number;
  now?: () => number;
  maxKeys?: number;
}): RateLimiter {
  const hits = new Map<string, number[]>();
  const now = options.now ?? Date.now;
  const maxKeys = options.maxKeys ?? 5_000;

  return {
    check(key) {
      const t = now();
      const cutoff = t - options.windowMs;
      const recent = (hits.get(key) ?? []).filter((time) => time > cutoff);

      if (recent.length >= options.limit) {
        hits.set(key, recent);
        const retryMs = recent[0] + options.windowMs - t;
        return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil(retryMs / 1000)) };
      }

      recent.push(t);
      hits.delete(key); // re-insert so the oldest keys are evicted first
      hits.set(key, recent);

      while (hits.size > maxKeys) {
        const oldest = hits.keys().next().value;
        if (oldest === undefined) break;
        hits.delete(oldest);
      }
      return { ok: true };
    },
  };
}

export function clientKey(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || request.headers.get("x-real-ip")?.trim() || "unknown";
}

export function parseRateLimit(value: string | undefined, fallback = 10): number {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 10_000 ? n : fallback;
}

function reject(status: number, code: string, message: string, headers: HeadersInit = {}): Response {
  return Response.json({ error: { code, message } }, { status, headers });
}

/** Returns a rejection Response, or null when the request may proceed. */
export function guardRequest(request: Request, limiter: RateLimiter): Response | null {
  const origin = request.headers.get("origin");
  if (origin) {
    const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
    let originHost: string | null = null;
    try {
      originHost = new URL(origin).host;
    } catch {
      originHost = null;
    }
    if (!host || originHost !== host) {
      return reject(403, "forbidden_origin", "Requests from this origin are not allowed.");
    }
  }

  const verdict = limiter.check(clientKey(request));
  if (!verdict.ok) {
    return reject(429, "rate_limited", "Too many requests. Please wait a moment and try again.", {
      "Retry-After": String(verdict.retryAfterSeconds),
    });
  }
  return null;
}
