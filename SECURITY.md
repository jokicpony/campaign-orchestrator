# Security Policy

## Reporting a vulnerability

**Please don't open a public issue for security problems.** Report them
privately through GitHub: this repository's **Security** tab → **Report a
vulnerability**. Include a description, steps to reproduce, and any relevant
logs (with tokens, account IDs and emails removed).

This is a volunteer-maintained project with no guaranteed response time, but
reports are taken seriously and fixed before public disclosure.

## Scope

This policy covers the Campaign Orchestrator code. Problems in the services it
uses (Firebase, Google Cloud, Vercel, Meta, Google AI) go to those vendors.
Your own instance's configuration — allowlists, rules, keys — is your
responsibility; [docs/SETUP.md](docs/SETUP.md) and
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#who-is-allowed-to-do-what) describe
the intended setup.

## Security model in brief

- **Sign-in and API access:** Firebase Google sign-in. Every sensitive API
  route verifies the Firebase ID token (`RS256` pinned) and checks the verified
  email against `AUTHORIZED_EMAILS` / `AUTHORIZED_EMAIL_DOMAINS`. In production
  an empty allowlist **denies everyone**. `ALLOW_ALL_AUTHENTICATED=true` admits
  any Google account to the API (and your server Gemini key); it isn't a
  supported public mode.
- **Firestore:** `firestore.rules` lets team members (the same allowlist,
  repeated in the rules with case-insensitive matching) share campaigns and
  settings, keeps per-user data owner-only, and denies all clients access to
  `serverSecrets` and `aiUsage`.
- **Meta tokens and the Gemini key** never reach the browser, request bodies
  from the browser, or URLs. Meta tokens live in `serverSecrets/{uid}`; the
  Gemini key is a server env var (`GEMINI_API_KEY`). Meta OAuth binds the
  caller's uid in an HMAC-signed `state` cookie, exchanges codes via POST body,
  writes connection metadata server-side, and never fetches Page access tokens.
- **No key files:** the server reaches Firestore through Workload Identity
  Federation (Vercel OIDC → short-lived Google credentials), bound to the
  production deployment only. Google Cloud IAM is part of the trust boundary:
  anyone with Owner, Editor or Firestore access on the project can read the
  stored tokens, so keep that list as small as the team allowlist.
- **Drive & video streaming:** each user's own short-lived Google token is held
  in the browser; `/api/video-proxy` requires both the `SameSite=Strict`
  `mco_drive_token` cookie and an `HttpOnly`, HMAC-signed `mco_video_session`
  cookie minted by an authenticated `POST /api/video-proxy/session`, and rejects
  cross-site `Sec-Fetch-Site` when present.
- **Outbound fetches & SSRF protection:** thumbnail proxies allow only Google
  hosts, validate every redirect hop manually, enforce streaming byte caps and
  timeouts, and verify raster magic bytes (`JPEG`/`PNG`/`WebP`/`GIF`). Campaign
  Context page fetching (`safeFetch.ts`) resolves and checks the actual
  connected IP on every redirect against private, loopback, link-local,
  metadata, and IPv6 special ranges, with strict size and time caps.
- **ID validation & security headers:** Meta and Drive IDs from the browser are
  validated before URL path interpolation (`src/lib/server/ids.ts`); external
  URLs rendered in the UI are validated for `http:`/`https:` (`src/lib/url.ts`);
  `next.config.ts` sends `Content-Security-Policy` (`frame-ancestors 'none'`),
  `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, HSTS, and
  `Referrer-Policy`.
- **Transcode function (optional):** publicly invocable but refuses requests
  without the shared `TRANSCODE_API_KEY` (constant-time compare, fails closed
  when unset), runs with `--concurrency=1`, restricts ffmpeg to
  `-protocol_whitelist file,pipe`, caps download size, and has no Google or Meta
  credentials of its own; deploy it with a dedicated service account that has
  no project roles ([docs/SETUP.md](docs/SETUP.md) step 7).
- **Thumbnail cache:** Firebase Storage, limited to the team and raster images
  under 5 MB by `storage.rules` — note that download URLs carry a token that
  bypasses the rules, so anyone holding a thumbnail URL can load it.
- **Nothing goes live by accident:** campaigns, ad sets and ads are always
  created paused.
- **No roles:** everyone on the allowlist can use every feature, including
  team-wide Settings. The app assumes a trusted team.

## Supported versions

Only the latest commit on `main` is maintained.
