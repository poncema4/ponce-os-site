# Security notes

A static portfolio plus one small serverless function (`api/leaderboard.ts`). This is the threat
model, what is hardened, and what is knowingly left alone.

## Hardened (OWASP Top 10 passes, 2026-10-15 and 2026-12-22)

| Area | What is in place |
|---|---|
| A05 Security misconfiguration | `vercel.json` sends a strict **Content-Security-Policy** (`script-src 'self'`, `connect-src 'self' https://api.github.com`, `frame-ancestors 'none'`, `object-src 'none'`, `base-uri 'self'`), plus `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy` (camera/mic/geo off), `Cross-Origin-Opener-Policy`, HSTS. The whole e2e suite runs against these exact headers. |
| A03 Injection / XSS | No `dangerouslySetInnerHTML`, no `eval`. User-visible text is rendered by React. Leaderboard names pass an **allow-list**, the same rule on client and server (a unit test holds them to the same answers): NFKC-normalise, keep only letters, digits, space, `_ . -`, collapse runs of spaces, trim, 14 characters max. Everything else (markup, quotes, control characters, zero-width and bidi-override characters, emoji) is dropped. The server rejects a name that is empty after cleaning. Repo links from the GitHub API are only rendered as links when they start with `https://github.com/`. |
| A01 / CSRF | `POST /api/leaderboard` only accepts `content-type: application/json` (otherwise 415), which a plain cross-site HTML form cannot send, and refuses any request whose `Origin` header is present and is not `https://poncema4.vercel.app` or a localhost dev origin (403). Vercel preview URLs are therefore refused too. |
| A04 Insecure design | The leaderboard cannot be made safe against fakes without accounts, so it is bounded instead: max score 5000, 10 submissions per IP per 60 s (IPv6 counted per /64; the counter and its expiry are set in one Redis `MULTI` with `EXPIRE NX`, so a counter can never be left without a TTL), bodies capped at 512 bytes (413), names capped at 14 chars, lower re-submits cannot lower a best, and the board is trimmed to the top 100 after every write so it cannot grow without bound. |
| A04 / cost | `GET /api/leaderboard` is CDN-cached (`public, s-maxage=15, stale-while-revalidate=60`), so heavy reading reaches Upstash at most about once per 15 s per edge region instead of once per request. Writes stay `no-store`. |
| A06 Vulnerable components | Pass of 2026-12-22: the unused shadcn/Lovable template packages (all `@radix-ui/*`, `@supabase/supabase-js`, `@tanstack/react-query`, `zod` and the rest) were removed, `tailwindcss-animate` moved to devDependencies, and the dev tooling upgraded (Vite 5 to 7, Vitest 2 to 5, the React SWC plugin 3 to 4, the `vercel` CLI to the latest). `npm audit --omit=dev` went from 9 advisories to 2; the full `npm audit` from 55 to 34. The 2 production ones are `react-router` / `react-router-dom` 6, whose only fix is a breaking v7 upgrade: the advisories cover open redirects via `<Link>`, `useNavigate` and `redirect()`, SSR hydration and a route-matching ReDoS, and the app has two plain routes, no SSR and no redirects. Of the other 32, all come from inside the `vercel` CLI devDependency (already the latest release), which never ships to the browser. |
| A09 Logging / errors | The API never returns stack traces; failures are a generic `leaderboard unavailable` and the game falls back to local scores. |
| Privacy | The `scan` command and the site's memory (visits, sections reached, discoveries) stay in the browser. Nothing is sent anywhere. Fonts are self-hosted, so no third party sees visitors. |

## Known limits (stated, not hidden)

1. **`VITE_ADMIN_KEY` is not a secret.** Vite inlines `VITE_*` variables into the public JavaScript
   bundle, so anyone can read it. It only unlocks a joke `cat secrets.txt`. Never reuse that value
   anywhere that matters. If it is unset in production, the `su` command simply always fails.
2. **Leaderboard scores can be forged (accepted risk).** The game runs entirely in the browser, so
   the server cannot tell a played score from a typed one: anyone can send a valid JSON POST with
   any score up to 5000, under any name, without an `Origin` header (curl, a script). The limits
   above bound the damage, not the possibility. That includes **board saturation**: someone who
   spreads submissions across many IPs (or IPv6 /64s) could fill all 100 kept places with
   fake scores near 5000, pushing real players off the board. Nothing is lost beyond the toy board
   itself (no accounts, no personal data, the game falls back to local scores), and the fix is to
   delete the `cast:board` key. Real protection would need accounts or server-side game
   simulation, which is out of proportion for a portfolio toy.
3. **CSP allows `style-src 'unsafe-inline'`** because React injects the stylesheet and inline `style`
   attributes. Scripts remain locked to `'self'`, which is the part that stops XSS.
4. **Preview/dev servers do not send these headers** (they come from `vercel.json` on Vercel). The
   Vite dev server binds to localhost only, so it is not reachable from the local network.
