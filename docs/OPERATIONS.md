# Operations — running your instance

Once [SETUP.md](SETUP.md) is done, the app needs little hands-on work.
Attention is needed when someone joins or leaves, when tokens expire, and when
Meta changes its API. How the system works is in
[ARCHITECTURE.md](ARCHITECTURE.md).

Where things are in the app: **Settings** opens from your avatar menu (top
right) or from the Settings pill in the Copywriter's Context Ribbon. Its tabs:
Connections, Ad Setup, Copywriter (model choice, brand voice, target personas,
kill list, custom angle presets), Usage (team AI tokens and estimated cost),
and Archived (including the optional 6-month idle-campaign auto-delete toggle).
Build/Review is the toggle in the header; publishing starts from Review Mode
(**Publish / Republish** in the header, or selecting ads in Overview).

## Users

Three separate things decide what a person can do:

1. **The team allowlist — whether they can use the app.** It exists in three
   places that must match:
   - Vercel environment variables `AUTHORIZED_EMAIL_DOMAINS` /
     `AUTHORIZED_EMAILS` (comma-separated) gate the API. Redeploy after
     changing them.
   - `firestore.rules` and `storage.rules` → `isTeamMember()` gate the
     database and the thumbnail cache. Edit both, commit and run
     `npx firebase-tools deploy --only firestore:rules,storage --project <project-id>`.
2. **Google Drive** — they see only the Drive folders their own Google account
   can open. (If your OAuth audience is External/Testing, they must also be a
   test user.)
3. **Meta** — they connect their own Facebook account in Settings →
   Connections and can publish only where that account has access in your
   business portfolio. While your Meta app is in Development mode they also
   need an app role.

To **remove** someone, **disable or delete them in Firebase console →
Authentication → Users** — that stops new sessions (note: an already-issued
Firebase ID token stays valid until its up-to-60-minute `exp` because API
routes and rules verify JWTs statelessly). Editing the allowlist or suspending
their Workspace account alone doesn't: a signed-in browser keeps getting fresh
Firebase tokens, and a domain allowlist can't exclude one person. Then delete
their `serverSecrets/{uid}` document (which stops Meta API calls immediately),
take any individual address off the allowlists, and remove their
business-portfolio access.

## Credentials to keep alive

- **Meta user tokens** last about 60 days; users reconnect when the app asks.
- **The Drive token** lasts about an hour (no refresh token); Settings →
  Connections → Reconnect Drive.
- **`GEMINI_API_KEY`** and **`META_APP_SECRET`** in Vercel — if you rotate
  one, update Vercel and redeploy.
- **`TRANSCODE_API_KEY`** lives in two places (the function's Secret Manager
  secret and Vercel). Rotate both together; until they match, only videos over
  50 MB fail.
- **Admin access:** make sure more than one person can administer the Vercel
  project, the Google Cloud project, the Meta app and the business portfolio —
  and no one else has Owner/Editor on the Google Cloud project, since that role
  can read every stored token. A Meta app owned by one person's developer
  account stops being manageable when they leave — attach it to the business
  portfolio.

After changing any environment variable, **redeploy** (Vercel → Deployments →
⋯ → Redeploy): running deployments keep the old values, and `NEXT_PUBLIC_*`
values are baked in at build.

## Upgrading

Pull the latest code into your copy, run
`npm run lint && npx tsc --noEmit && npm test && npm run build`, and push to
deploy. Then check the commits you pulled for:

- `firestore.rules` / `storage.rules` changes → redeploy the rules (keep your
  allowlist);
- OAuth scope changes (`src/app/api/auth/meta/route.ts`) → every user
  reconnects Meta;
- `functions/transcode-and-upload/` changes → redeploy the function
  (`PROJECT_ID=<project-id> bash functions/transcode-and-upload/deploy.sh`);
- a Graph API version bump (`src/lib/meta/constants.ts`) → also redeploy the
  function, which pins its own copy
  (`functions/transcode-and-upload/src/index.ts`).

**Testing:** Workload Identity works only on the production deployment, so Meta
features (503) fail on previews, and locally unless your ADC can read
Firestore (with `GCP_PROJECT_ID` set). The Copywriter needs only
`GEMINI_API_KEY`. Everything publishes **paused**, so testing in production is
safe: publish to a test campaign, check it in Ads Manager, delete it.

## Campaign cleanup

Idle-campaign retention (see [ARCHITECTURE.md](ARCHITECTURE.md#flow-2--building-ads-build-mode))
runs on the first sign-in of each UTC day via `POST /api/campaigns/cleanup`. It
records each run in Firestore `campaignCleanup/{day}`. While Settings →
Archived → "Delete campaigns no one has opened in 6 months" is off (the
default), `due` lists what would have been deleted and campaigns still show a
14-day warning tag before deletion. To stop deletions, untick the switch. A
deleted campaign can't be brought back without Firestore backups; its published
ads remain in Meta and `aiUsage` history stays intact.

## When something breaks

Start with the error the app shows — the publish results screen translates
Meta's errors into plain language. For detail, open your hosting logs
(Vercel → Logs): publish logs carry a short `sid`, and every Meta failure logs
the full error envelope (`fbtrace_id`, `error_user_msg`, the payload sent).
Vercel keeps runtime logs only briefly (about a day on Pro), so copy what you
need straight away.

**"Reconnect Meta" / 401 `TOKEN_EXPIRED`.** The user's Meta token expired or
was never stored. Settings → Connections → Connect Meta.

**503 `TOKEN_STORE_UNAVAILABLE` on every Meta action.** The server can't reach
`serverSecrets`; reconnecting won't help. Check the five `GCP_*` variables (all
must be set — a partial set is refused), that Vercel's OIDC Federation is on
(Team mode), and that the Workload Identity provider and binding use your
current Vercel team slug and project name (renaming either breaks them). On
preview deployments this is expected. Locally, ensure `GCP_PROJECT_ID` is set
and your `gcloud auth application-default login` account has Firestore access.

**Every API call returns 403.** The user isn't on the allowlist, or the
`AUTHORIZED_*` variables are missing (an empty allowlist denies everyone in
production).

**Campaigns or settings won't load / "permission denied".** The user isn't in
`firestore.rules` `isTeamMember()`, or the rules weren't deployed after an edit.

**Drive calls fail with "API has not been used in project".** Enable the Google
Drive API on the project (`gcloud services enable drive.googleapis.com`).

**Sign-in popup fails.** Your domain isn't in Firebase Authentication →
Authorized domains, or the user isn't allowed by your OAuth audience.

**Meta connect fails with a redirect error.** `META_REDIRECT_URI` must exactly
match a Valid OAuth Redirect URI in the Meta app.

**Drive assets don't load / "Connect Drive to preview".** The Drive token
expired; Settings → Connections → Reconnect Drive.

**Video preview fails with 401.** The `mco_video_session` or `mco_drive_token`
cookie expired; refresh the page or Reconnect Drive.

**A video "failed processing".** Meta couldn't process the file; re-export and
re-upload it. Videos over 50 MB failing with 401 → `TRANSCODE_API_KEY` mismatch
between Vercel and the function.

**"User request limit reached" (code 17) or other rate limit.** Wait 10–15
minutes and publish again; the batch stops starting new ads automatically and
marks the rest "Not started".

**"Published — check" (amber).** A Multi-Media or multi-size Single ad was
created, but the read-back failed or found fewer media/stacks/rules than sent.
Open the warning, then inspect the ad in Ads Manager.

**A Meta error about a field or format.** Meta probably changed something. Look
the error up in the
[Marketing API changelog](https://developers.facebook.com/docs/graph-api/changelog/)
and reproduce it with `scripts/probe-multi-media.mts validate`
([META_API.md](META_API.md#probing-meta-yourself)).

**Stopped or failed partway.** Campaigns and ad sets created before the failure
stay in Ads Manager (paused), and Drive files may already be renamed.
Re-publishing a row creates a new ad.

**"Campaign is locked by another user".** Someone else has it open. The lock
expires 10 minutes after their tab closes.

**The Copywriter fails.** Settings → Copywriter says what's wrong: missing
`GEMINI_API_KEY` (set in Vercel and redeploy), rejected key, or a retired
model. If the chosen model 404s, the route automatically tries the other choice
and then the fallback model in `src/lib/ai/gemini.ts`. A context link showing
an error means the page couldn't be read (private address, login wall, bot
check, unsupported file type, >5 s or PDF >14 MB / >15 s); paste key facts into
the Campaign Context notes instead. Google Drive/Docs links must be shared as
"Anyone with the link" (folders cannot be read).

### Known issues

- No campaign-level undo.
- **Permanent delete has no undo:** anyone can permanently delete an archived
  campaign (Settings → Archived), and the app doesn't back up Firestore. Turn
  on point-in-time recovery or scheduled exports (Firestore → Disaster
  recovery).

## Will need attention eventually

- **Meta Marketing API versions** expire about a year after release. Bump
  `GRAPH_API_VERSION` in `src/lib/meta/constants.ts`, the constant in
  `functions/transcode-and-upload/src/index.ts` and `GRAPH` in
  `scripts/probe-multi-media.mts`; redeploy the app and the function, and test
  a publish of every ad type.
- **Runtimes and security patches.** The app pins `engines.node` to
  `>=22 <25` (Vercel picks the newest patched line in range) and the Cloud
  Function runs `nodejs22` (`deploy.sh`), which leaves support in April 2027.
  A major move means editing those two places, redeploying the function and
  testing a >50 MB video. Watch the Next.js blog's security releases:
  `npm audit` can lag newly announced advisories.
- **`npm audit` and `overrides`:** `package.json` uses `overrides` to lift
  `@firebase/firestore`'s `@grpc/grpc-js`, `google-gax`'s `rimraf`/`glob`, and
  `@vercel/oidc`'s `zod`. Drop an entry once its parent ships the fix, and
  never run `npm audit fix --force` (it downgrades Firebase).
- **Gemini model ids and pricing:** preview models get shut down and old ids
  404. Update model ids in `src/lib/ai/gemini.ts` and their per-million token
  prices in `src/lib/ai/usage.ts`.

## Design decisions

- **Everything publishes paused.** A person turns ads on in Ads Manager.
- **Secrets stay server-side** — Meta tokens in `serverSecrets` via Workload
  Identity, Gemini key in server env; no key files anywhere.
- **Gates fail closed** — no allowlist means no access.
- **No roles** — everyone on the allowlist can use every feature, including
  team-wide Settings. Built for a small, trusted team.
- **"ASC" in the wizard creates a standard Sales campaign** — Meta removed API
  creation of Advantage+ Shopping campaigns.
- **Multi-Media stacks automatically** by file name and pixel size; Flexible
  was retired once Multi-Media proved reliable.
- **Three ads publish at a time** (`PUBLISH_CONCURRENCY`), conservative for
  Meta's rate limits, with per-batch upload and video-ready deduplication.
- **Gemini-only Copywriter with one team key** — keeps setup simple, enables
  prefix caching across a campaign, and tracks team usage in one place. Steered
  via built-in and custom team angle presets, plain-English tweaks, per-ad
  creative notes, and Campaign Context links/notes right inside the Copywriter
  (em dashes and en dashes are removed silently in both the prompt and parser).
