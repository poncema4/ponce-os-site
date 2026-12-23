// ponce-os leaderboard — a Vercel Function. The site's first real backend.
//
// Storage: Upstash Redis (what Vercel KV became). One sorted set does the whole job:
//   ZADD  cast:board <score> <name>     -> submit
//   ZREVRANGE cast:board 0 9 WITHSCORES -> top 10
//
// THREAT MODEL, stated plainly: this endpoint is public and unauthenticated, so anyone
// can POST a fake score. That is unavoidable for a game that runs in the browser (see
// SECURITY.md, "accepted risks"). What we DO do:
//   - cap the score at something humanly reachable (MAX_SCORE)
//   - rate-limit per IP (IPv6 per /64) so nobody can flood the board
//   - names pass an ALLOW-list (letters, digits, space, _ . -) and a length cap
//   - JSON only, same-origin only (browser Origin check), bodies capped at 512 bytes
//   - the board is trimmed to the top 100 so it can never grow without bound
//   - GET is CDN-cached for 15 s so reads cannot burn the Upstash quota
// This is a toy leaderboard on a portfolio, not a tournament. Cheap to fake, cheap to fix.

import { Redis } from "@upstash/redis";

const BOARD = "cast:board";
const BOARD_KEEP = 100;      // entries kept after every write (top N by score)
const MAX_SCORE = 5000;      // ~50 krakens. beyond this you didn't play, you POSTed.
const MAX_NAME = 14;
const MAX_BODY = 512;        // bytes; a real submission is ~40
const RATE_MAX = 10;         // submissions per IP per window
const RATE_WINDOW = 60;      // seconds

const ALLOWED_ORIGINS = new Set(["https://poncema4.vercel.app"]);
const DEV_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/;

const GET_CACHE = "public, s-maxage=15, stale-while-revalidate=60";

// The Vercel<->Upstash integration injects EITHER the Upstash names OR the legacy KV
// names depending on how it provisions. Accept both so setup can't silently no-op.
function makeRedis(): Redis {
  const url =
    process.env.UPSTASH_REDIS_REST_URL ??
    process.env.KV_REST_API_URL ??
    "";
  const token =
    process.env.UPSTASH_REDIS_REST_TOKEN ??
    process.env.KV_REST_API_TOKEN ??
    "";
  if (!url || !token) {
    throw new Error(
      "leaderboard not configured: set UPSTASH_REDIS_REST_URL/_TOKEN (or KV_REST_API_URL/_TOKEN)"
    );
  }
  return new Redis({ url, token });
}

/**
 * Allow-list name cleaning. Mirrors cleanName() in src/components/ponce-os/leaderboard.ts
 * (a unit test holds the two to the same answers). NFKC first, so full-width and other
 * compatibility forms fold to their plain letters; then only letters, digits, space, _ . -
 * survive. Returns "" when nothing is left; the caller rejects that.
 */
export function cleanName(s: unknown): string {
  const kept = String(s ?? "")
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N} _.-]/gu, "")
    .replace(/ {2,}/g, " ")
    .trim();
  // cap by code points, not UTF-16 units, so a cut never splits a surrogate pair
  return Array.from(kept).slice(0, MAX_NAME).join("").trim();
}

/** Production origin, or a localhost dev origin. */
export function originAllowed(origin: string): boolean {
  return ALLOWED_ORIGINS.has(origin) || DEV_ORIGIN.test(origin);
}

/**
 * Rate-limit key for a client address. IPv4 is used as is; IPv6 is cut to its /64,
 * because one host usually owns a whole /64 and could otherwise rotate addresses.
 * Anything that does not parse becomes "unknown" (one shared bucket), never raw input.
 */
export function ipKey(raw: string): string {
  let ip = raw.trim().toLowerCase();
  if (ip.startsWith("[")) {
    const end = ip.indexOf("]");
    ip = end > 0 ? ip.slice(1, end) : ip.slice(1);
  }
  ip = ip.split("%")[0]; // drop an IPv6 zone id
  const v4 = /^(?:::ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip);
  if (v4) return v4[1];
  if (ip.includes(":") && /^[0-9a-f:]+$/.test(ip)) {
    const halves = ip.split("::");
    if (halves.length <= 2) {
      const left = halves[0] ? halves[0].split(":") : [];
      const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
      const fill = halves.length === 2 ? 8 - left.length - right.length : 0;
      const groups = [...left, ...Array(Math.max(fill, 0)).fill("0"), ...right];
      if (groups.length === 8 && groups.every((g) => g.length >= 1 && g.length <= 4)) {
        return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":") + "::/64";
      }
    }
  }
  return "unknown";
}

/** Client address: Vercel's x-real-ip first, then the first x-forwarded-for entry. */
export function clientIp(headers: Headers): string {
  const real = headers.get("x-real-ip")?.trim();
  if (real) return ipKey(real);
  const fwd = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  if (fwd) return ipKey(fwd);
  return "unknown";
}

/** Read at most `limit` bytes of the body. Returns null as soon as it goes over. */
async function readCapped(req: Request, limit: number): Promise<string | null> {
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) { all.set(c, at); at += c.byteLength; }
  return new TextDecoder().decode(all);
}

export const config = { runtime: "edge" };

export default async function handler(req: Request): Promise<Response> {
  const json = (body: unknown, status = 200, cache = "no-store") =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", "cache-control": cache },
    });

  try {
    if (req.method === "GET") {
      const redis = makeRedis();
      const raw = (await redis.zrange(BOARD, 0, 9, { rev: true, withScores: true })) as (string | number)[];
      const top: { name: string; score: number }[] = [];
      for (let i = 0; i < raw.length; i += 2) {
        top.push({ name: String(raw[i]), score: Number(raw[i + 1]) });
      }
      return json({ top }, 200, GET_CACHE);
    }

    if (req.method === "POST") {
      // --- cheap checks first: none of these touch Redis ---
      const ctype = (req.headers.get("content-type") ?? "").toLowerCase();
      if (!ctype.startsWith("application/json")) return json({ error: "unsupported media type" }, 415);

      // Browsers always send Origin on a cross-site POST; a foreign one is refused.
      // No Origin at all (curl, scripts) is not a browser CSRF and is left to the other limits.
      const origin = req.headers.get("origin");
      if (origin !== null && !originAllowed(origin)) return json({ error: "forbidden" }, 403);

      const declared = req.headers.get("content-length");
      if (declared !== null && !(Number(declared) <= MAX_BODY)) return json({ error: "payload too large" }, 413);
      const text = await readCapped(req, MAX_BODY); // the header can lie or be missing
      if (text === null) return json({ error: "payload too large" }, 413);

      let body: { name?: unknown; score?: unknown } = {};
      try {
        const parsed: unknown = JSON.parse(text);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as typeof body;
      } catch { /* malformed JSON is just a bad request below */ }

      const name = typeof body.name === "string" ? cleanName(body.name) : "";
      if (!name) return json({ error: "bad name" }, 400);
      const score = Math.floor(Number(body.score));
      if (!Number.isFinite(score) || score <= 0) return json({ error: "bad score" }, 400);
      if (score > MAX_SCORE) return json({ error: "implausible score" }, 400);

      const redis = makeRedis();

      // --- rate limit per IP (IPv6 per /64) ---
      // INCR and EXPIRE run in one MULTI, and EXPIRE NX only sets a TTL when the key has none,
      // so a counter can never be left without an expiry (the old INCR-then-EXPIRE could).
      const rlKey = `cast:rl:${clientIp(req.headers)}`;
      const [hits] = await redis.multi().incr(rlKey).expire(rlKey, RATE_WINDOW, "nx").exec();
      if (Number(hits) > RATE_MAX) return json({ error: "slow down" }, 429);

      // only keep a player's BEST (GT never lowers an entry), then trim to the top N
      const [, , rank] = await redis
        .multi()
        .zadd(BOARD, { gt: true }, { score, member: name })
        .zremrangebyrank(BOARD, 0, -(BOARD_KEEP + 1))
        .zrevrank(BOARD, name)
        .exec();
      return json({ ok: true, name, score, rank: rank === null ? null : Number(rank) + 1 });
    }

    return json({ error: "method not allowed" }, 405);
  } catch (e) {
    // never 500 the game — the frontend falls back to local scores
    // the real reason goes to the server log only; visitors get a generic message (no env names, no stack)
    console.error("leaderboard error:", String(e).slice(0, 200));
    return json({ error: "leaderboard unavailable" }, 503);
  }
}
