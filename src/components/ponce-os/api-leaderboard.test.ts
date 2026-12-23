// The leaderboard function's request rules (OWASP pass 2026-12-22), run against an in-memory
// stand-in for Upstash so no network or real database is touched.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

type Call = { cmd: string; args: unknown[] };
const fake = vi.hoisted(() => ({
  calls: [] as { cmd: string; args: unknown[] }[],
  board: new Map<string, number>(),
  counters: new Map<string, number>(),
  ttl: new Map<string, number>(),
}));

vi.mock("@upstash/redis", () => {
  const sortedDesc = () => [...fake.board.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? 1 : -1));
  const run = (cmd: string, args: unknown[]): unknown => {
    fake.calls.push({ cmd, args });
    switch (cmd) {
      case "incr": {
        const k = args[0] as string;
        const v = (fake.counters.get(k) ?? 0) + 1;
        fake.counters.set(k, v);
        return v;
      }
      case "expire": {
        const [k, s, opt] = args as [string, number, string | undefined];
        if (opt?.toLowerCase() === "nx" && fake.ttl.has(k)) return 0;
        fake.ttl.set(k, s);
        return 1;
      }
      case "zadd": {
        const [, , { score, member }] = args as [string, unknown, { score: number; member: string }];
        const cur = fake.board.get(member);
        if (cur === undefined || score > cur) fake.board.set(member, score);
        return 1;
      }
      case "zremrangebyrank": {
        const [, start, stop] = args as [string, number, number];
        const asc = sortedDesc().reverse();
        const n = asc.length;
        const s = start < 0 ? n + start : start;
        const e = stop < 0 ? n + stop : stop;
        let removed = 0;
        for (let i = Math.max(s, 0); i <= Math.min(e, n - 1); i++) { fake.board.delete(asc[i][0]); removed++; }
        return removed;
      }
      case "zrevrank": {
        const i = sortedDesc().findIndex(([m]) => m === args[1]);
        return i < 0 ? null : i;
      }
      case "zrange":
        return sortedDesc().slice(0, 10).flatMap(([m, s]) => [m, s]);
      default:
        throw new Error(`fake redis: ${cmd} not supported`);
    }
  };
  class FakePipeline {
    private queued: [string, unknown[]][] = [];
    constructor() {
      for (const cmd of ["incr", "expire", "zadd", "zremrangebyrank", "zrevrank"]) {
        (this as unknown as Record<string, unknown>)[cmd] = (...args: unknown[]) => { this.queued.push([cmd, args]); return this; };
      }
    }
    async exec() {
      fake.calls.push({ cmd: "multi", args: [this.queued.map(([c]) => c)] });
      return this.queued.map(([c, a]) => run(c, a));
    }
  }
  class Redis {
    multi() { return new FakePipeline(); }
    pipeline() { return new FakePipeline(); }
    async zrange(...args: unknown[]) { return run("zrange", args); }
    async incr(...args: unknown[]) { return run("incr", args); }
    async expire(...args: unknown[]) { return run("expire", args); }
    async zadd(...args: unknown[]) { return run("zadd", args); }
    async zrevrank(...args: unknown[]) { return run("zrevrank", args); }
  }
  return { Redis };
});

import handler, { cleanName as serverClean, clientIp, ipKey, originAllowed } from "../../../api/leaderboard";
import { cleanName as clientClean } from "./leaderboard";

const URL_ = "https://poncema4.vercel.app/api/leaderboard";
const post = (body: unknown, headers: Record<string, string> = {}) =>
  handler(new Request(URL_, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://poncema4.vercel.app", "x-real-ip": "203.0.113.7", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }));

const saved = { ...process.env };
beforeEach(() => {
  process.env.UPSTASH_REDIS_REST_URL = "https://fake.invalid";
  process.env.UPSTASH_REDIS_REST_TOKEN = "fake";
  fake.calls.length = 0;
  fake.board.clear();
  fake.counters.clear();
  fake.ttl.clear();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { process.env = { ...saved }; vi.restoreAllMocks(); });

const calls = (cmd: string): Call[] => fake.calls.filter((c) => c.cmd === cmd);

describe("POST: accepts a normal submission", () => {
  it("stores the score and returns the rank", async () => {
    const res = await post({ name: "marco", score: 120 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, name: "marco", score: 120, rank: 1 });
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("accepts the client's own request shape (content-type with charset, no Origin)", async () => {
    const res = await handler(new Request(URL_, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ name: "marco", score: 5 }),
    }));
    expect(res.status).toBe(200);
  });
});

describe("POST: board is trimmed to the top 100", () => {
  it("issues ZREMRANGEBYRANK 0 -101 after every ZADD", async () => {
    await post({ name: "a", score: 1 });
    expect(calls("zremrangebyrank")[0].args).toEqual(["cast:board", 0, -101]);
    const multi = calls("multi").map((c) => c.args[0]);
    expect(multi).toContainEqual(["zadd", "zremrangebyrank", "zrevrank"]);
  });

  it("never holds more than 100 entries", async () => {
    for (let i = 1; i <= 120; i++) {
      fake.counters.clear(); // not testing the rate limit here
      await post({ name: `p${i}`, score: i }, { "x-real-ip": `198.51.100.${i % 250}` });
    }
    expect(fake.board.size).toBe(100);
    expect(fake.board.has("p1")).toBe(false);   // lowest scores fell off
    expect(fake.board.has("p120")).toBe(true);
  });
});

describe("GET: CDN-cached", () => {
  it("sets a short public s-maxage", async () => {
    fake.board.set("marco", 50);
    const res = await handler(new Request(URL_));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, s-maxage=15, stale-while-revalidate=60");
    expect(await res.json()).toEqual({ top: [{ name: "marco", score: 50 }] });
  });

  it("a failed GET is not cached", async () => {
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    const res = await handler(new Request(URL_));
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
});

describe("POST: name allow-list", () => {
  it("cleans markup and stores the cleaned name", async () => {
    const res = await post({ name: '<img src=x onerror=alert(1)>', score: 3 });
    const body = await res.json();
    expect(body.name).toBe("img srcx onerr");
    expect(body.name).toMatch(/^[\p{L}\p{N} _.-]+$/u);
  });

  it("rejects a name that is empty after cleaning", async () => {
    for (const name of ["", "   ", "<>&\"'`", "‮​", 42, null]) {
      const res = await post({ name, score: 3 });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "bad name" });
    }
    expect(fake.board.size).toBe(0);
  });
});

describe("cleanName (server and client agree)", () => {
  const cases: [string, string][] = [
    ["marco", "marco"],
    ["  Ma   rco  ", "Ma rco"],
    ["<script>x</script>", "scriptxscript"],
    ["ｍａｒｃｏ", "marco"],                 // full-width folds under NFKC
    ["José_Ñ.o-9", "José_Ñ.o-9"],          // letters from any script stay
    ["名前テスト", "名前テスト"],
    ["a‮b​c", "abc"],            // bidi override + zero-width space removed
    ["a\tb\nc\x00d", "abcd"],               // control characters removed
    ["😀fish🐟", "fish"],                   // emoji are not letters
    ["a".repeat(40), "a".repeat(14)],
    ["abcdefghijklm\u{20000}z", "abcdefghijklm\u{20000}"], // cap by code point: the astral letter stays whole
    ["abcdefghijklm z", "abcdefghijklm"],  // a cut that ends on a space is trimmed
  ];
  it.each(cases)("%j -> %j", (input, want) => {
    expect(serverClean(input)).toBe(want);
    expect(clientClean(input)).toBe(want);
  });

  it("client falls back to anon where the server rejects", () => {
    expect(serverClean("<>")).toBe("");
    expect(clientClean("<>")).toBe("anon");
  });
});

describe("POST: cross-site and content-type checks", () => {
  it("rejects a non-JSON content type with 415 (no Redis call)", async () => {
    for (const ct of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x"]) {
      const res = await post({ name: "m", score: 1 }, { "content-type": ct });
      expect(res.status).toBe(415);
    }
    const res = await handler(new Request(URL_, { method: "POST", body: "{}" , headers: { "content-type": "" } }));
    expect(res.status).toBe(415);
    expect(fake.calls).toHaveLength(0);
  });

  it("rejects a foreign Origin with 403 (no Redis call)", async () => {
    for (const origin of ["https://evil.example", "https://poncema4.vercel.app.evil.example", "http://poncema4.vercel.app", "null", "http://localhost.evil.example"]) {
      const res = await post({ name: "m", score: 1 }, { origin });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "forbidden" });
    }
    expect(fake.calls).toHaveLength(0);
  });

  it("allows the production origin and localhost dev origins", async () => {
    expect(originAllowed("https://poncema4.vercel.app")).toBe(true);
    expect(originAllowed("http://localhost:8080")).toBe(true);
    expect(originAllowed("http://localhost:4173")).toBe(true);
    expect(originAllowed("http://127.0.0.1:8080")).toBe(true);
    expect(originAllowed("http://[::1]:8080")).toBe(true);
    expect(originAllowed("https://poncema4.vercel.app/")).toBe(false);
    expect((await post({ name: "m", score: 1 }, { origin: "http://localhost:8080" })).status).toBe(200);
  });
});

describe("POST: body size cap", () => {
  it("413 when content-length is over 512", async () => {
    const res = await post({ name: "m", score: 1 }, { "content-length": "513" });
    expect(res.status).toBe(413);
    expect(fake.calls).toHaveLength(0);
  });

  it("413 when the body itself is over 512 bytes, whatever the header says", async () => {
    const big = JSON.stringify({ name: "m", score: 1, pad: "x".repeat(600) });
    expect((await post(big)).status).toBe(413);
    expect(fake.calls).toHaveLength(0);
  });

  it("a body of exactly 512 bytes is accepted", async () => {
    const base = JSON.stringify({ name: "m", score: 1, pad: "" });
    const exact = JSON.stringify({ name: "m", score: 1, pad: "x".repeat(512 - base.length) });
    expect(new TextEncoder().encode(exact).length).toBe(512);
    expect((await post(exact)).status).toBe(200);
  });

  it("malformed JSON is a 400, not a 503", async () => {
    expect((await post("{not json")).status).toBe(400);
    expect((await post("[1,2]")).status).toBe(400);
  });
});

describe("POST: rate limiter", () => {
  it("INCR and EXPIRE NX run together in one MULTI", async () => {
    await post({ name: "m", score: 1 });
    expect(calls("multi")[0].args[0]).toEqual(["incr", "expire"]);
    expect(calls("expire")[0].args).toEqual(["cast:rl:203.0.113.7", 60, "nx"]);
  });

  it("the TTL is set once and not pushed forward by later hits", async () => {
    await post({ name: "m", score: 1 });
    await post({ name: "m", score: 2 });
    expect(fake.ttl.get("cast:rl:203.0.113.7")).toBe(60);
    expect(calls("expire")).toHaveLength(2); // both sent, the second is a no-op under NX
  });

  it("the 11th submission in the window gets 429", async () => {
    for (let i = 0; i < 10; i++) expect((await post({ name: "m", score: i + 1 })).status).toBe(200);
    const res = await post({ name: "m", score: 99 });
    expect(res.status).toBe(429);
    expect(fake.board.get("m")).toBe(10);
  });

  it("IPv6 addresses in the same /64 share one bucket", async () => {
    for (let i = 0; i < 10; i++) await post({ name: "m", score: 1 }, { "x-real-ip": `2001:db8:1:2::${i + 1}` });
    expect((await post({ name: "m", score: 1 }, { "x-real-ip": "2001:db8:1:2:ffff:ffff:ffff:ffff" })).status).toBe(429);
    expect((await post({ name: "m", score: 1 }, { "x-real-ip": "2001:db8:1:3::1" })).status).toBe(200);
  });
});

describe("client address", () => {
  it("prefers x-real-ip, then the first x-forwarded-for entry, then unknown", () => {
    expect(clientIp(new Headers({ "x-real-ip": "203.0.113.9", "x-forwarded-for": "198.51.100.1" }))).toBe("203.0.113.9");
    expect(clientIp(new Headers({ "x-forwarded-for": "198.51.100.1, 10.0.0.1" }))).toBe("198.51.100.1");
    expect(clientIp(new Headers())).toBe("unknown");
  });

  it("cuts IPv6 to its /64 and normalises the spelling", () => {
    expect(ipKey("2001:0db8:0001:0002:0003:0004:0005:0006")).toBe("2001:db8:1:2::/64");
    expect(ipKey("2001:db8:1:2::9")).toBe("2001:db8:1:2::/64");
    expect(ipKey("[2001:DB8::1]")).toBe("2001:db8:0:0::/64");
    expect(ipKey("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
    expect(ipKey("::1")).toBe("0:0:0:0::/64");
    expect(ipKey("::ffff:203.0.113.5")).toBe("203.0.113.5");
  });

  it("never turns junk into a key", () => {
    for (const junk of ["", "not-an-ip", "1:2:3:4:5:6:7:8:9", "1::2::3", "cast:board", "12345::1"]) {
      expect(ipKey(junk)).toBe("unknown");
    }
  });
});

describe("errors stay generic", () => {
  it("a Redis failure is a 503 with no internals", async () => {
    process.env.UPSTASH_REDIS_REST_URL = "";
    delete process.env.KV_REST_API_URL;
    const res = await post({ name: "m", score: 1 });
    expect(res.status).toBe(503);
    expect(await res.text()).not.toMatch(/UPSTASH|KV_REST|token|stack|Error:/i);
  });
});
