# Architecture — how Campaign Orchestrator fits together

How the pieces connect, what each flow does, and the rules that keep it
working. Running it day to day (users, credentials, upgrading, fixing things)
is in [OPERATIONS.md](OPERATIONS.md); Meta payload details are in
[META_API.md](META_API.md).

## The one-sentence version

A team builds Meta ads in a shared browser workspace — creative from Google
Drive, copy from past top performers and a Gemini AI copywriter — reviews them,
then publishes them to Meta through the Marketing API, always **PAUSED**.

Firestore holds the workspace (campaigns, rows, settings). Drive holds the
creative. Meta holds the published result. The app never stores image or video
files itself; at publish they go Drive → Meta server-to-server.

## The pieces

```
 Browser (Next.js app)                         Vercel (API routes)                 External
 ─────────────────────                         ───────────────────                 ────────
 Firebase Auth (Google sign-in) ──ID token──▶  requireAuth (JWT + allowlist)
 Firestore client SDK ◀──────────────────────────────────────────────────────▶  Firestore
   campaigns, settings/global, users/{uid}                                     (rules gate clients)
 Drive token (from the sign-in popup) ──────▶  /api/drive/rename,          ──▶ Google Drive
                                               /api/meta/upload/from-drive
                                               /api/meta/*  ── Meta token ────▶ Meta Graph API v25
                                                 │  read from serverSecrets via
                                                 │  Workload Identity (no key)
                                               /api/ai/copy ─ GEMINI_API_KEY ▶ Gemini
                                                 (also reads public pages
                                                  for campaign context)
                                               /api/meta/upload (>50 MB video) ▶ Cloud Function
                                                                                 (ffmpeg → Meta)
```

| Piece | What it is | Code |
|---|---|---|
| App | Next.js 16 App Router, React 19, Tailwind 4, one page (`/`) with Build and Review modes plus a Settings modal | `src/app/page.tsx`, `src/components/` |
| API routes | Server side of everything that needs a secret: Meta, Drive renames/transfers, AI, thumbnails, video proxy, cleanup | `src/app/api/` |
| Firebase Auth | Google sign-in popup; also returns the Drive access token | `src/components/AuthContext.tsx` |
| Firestore | The shared workspace and settings; plus `serverSecrets`, `aiUsage`, `campaignCleanup` (backend only) | `src/lib/firebase/`, `src/lib/server/` |
| Firebase Storage | Thumbnail cache (`thumbnails/{driveFileId}.jpg`) | `src/lib/firebase/thumbnailCache.ts` |
| Google Drive | Source of all creative; files are renamed to the ad name at publish | `src/lib/google/driveService.ts` |
| Meta Marketing API | Campaigns, ad sets, image/video upload, ads, insights. Version pinned in `src/lib/meta/constants.ts` | `src/lib/meta/`, `src/app/api/meta/` |
| Transcode function | GCP Cloud Function (gen2): streams a >50 MB video from Drive, re-encodes with ffmpeg, uploads to Meta | `functions/transcode-and-upload/` |
| Gemini | The copywriter and page summarizer, through the Vercel AI SDK, with one team key from the server env | `src/app/api/ai/copy/`, `src/lib/ai/` |

## Who is allowed to do what

Four separate gates. Each fails closed.

1. **Who can use the API.** Every sensitive route calls `requireAuth`
   (`src/lib/server/verifyAuth.ts`): it verifies the Firebase ID token against
   Google's public keys (`jose`, `RS256` pinned, no Admin SDK), then checks the
   verified email against `AUTHORIZED_EMAILS` / `AUTHORIZED_EMAIL_DOMAINS`. In
   production, **no allowlist means every request is denied**
   (`ALLOW_ALL_AUTHENTICATED=true` would admit any Google account — leave unset
   for team deployments). The client attaches the token with `authedFetch`
   (`src/lib/api/authedFetch.ts`).
2. **Who can read Firestore from the browser.** `firestore.rules`:

   | Path | Access |
   |---|---|
   | `campaigns/{id}`, `campaigns/{id}/rows/{rowId}`, `settings/global` | any team member |
   | `users/{uid}/**` | that user only |
   | `serverSecrets/{uid}` | **no client, ever** — backend only |
   | `aiUsage/*`, `campaignCleanup/*` | no client — backend only (Usage read via `GET /api/ai/usage`) |
   | everything else | denied |

   "Team member" (`isTeamMember()`) is a verified email matching the allowlist
   **written into the rules files** (case-insensitive) — rules can't read env
   vars, so the allowlist is repeated in `firestore.rules`, `storage.rules`
   (the thumbnail cache: team-only, raster images under 5 MB) and the env vars,
   kept in sync by hand.
3. **Secrets never reach the browser.** Each user's Meta long-lived token
   (~60 days) lives in `serverSecrets/{uid}`; the team's Gemini key is a server
   env var (`GEMINI_API_KEY`). API routes reach Firestore as a service account
   through **Workload Identity Federation**: Vercel's per-deployment OIDC token
   is exchanged for short-lived Google credentials
   (`src/lib/server/gcpFirestore.ts`). There is no service-account key file.
   The binding covers the **production** deployment only; locally the code uses
   Application Default Credentials. Anyone with Owner, Editor or Firestore
   access on the Google Cloud project can also read `serverSecrets` — keep the
   project's IAM list as small as the team allowlist.
4. **Who can publish to which ad account** is Meta's decision: the app acts
   with each user's own token, so a user can only publish where their Facebook
   account has access.

Everyone who passes the allowlist can use every feature, including Settings.
There are no roles.

## What's in the database

Firestore (Native mode). Types are in `src/types/index.ts`.

| Path | Holds | Written by |
|---|---|---|
| `campaigns/{id}` | A workspace tab: `name`, `status`, `archiveStatus`, `position`, `brief` (`keyMessages` = copywriter notes, `contextLinks`, `contextPages` = summarized text from links and row landing pages, `driveFolderUrl`), `palette` (copy library), `rowsStorage: 'subcollection'`, denormalized `rowCount` / `publishedRowCount`, lock fields (`lockedBy`, `lockedByName`, `lockedAt`), `lastOpenedAt`, `deletionWarnedAt` | Client; `deletionWarnedAt` and recursive deletes by the cleanup job |
| `campaigns/{id}/rows/{rowId}` | One ad: `position` (0-based order), `assets[]` (Drive file id, name, dimensions…), `slots` (5 primary texts, 5+ headlines), `adType`, URL, `callToAction`, `namingValues`, `generatedAdName`, `reviewStatus`, `comments[]`, `lastPublishedAt`, `metaAdId`. Diff-written in `writeBatch` chunks; legacy parent `rows[]` arrays migrate automatically on first edit or via `scripts/migrate-rows-to-subcollection.mjs` | Client |
| `settings/global` | Team-wide settings: `brandVoice`, `targetPersonas`, `killList`, `copyModel`, `autoDeleteOldCampaigns`, ad-type aliases, naming templates, URL parameters, `defaultAdAccountId`, `defaultAgeMin` | Client (Settings modal) |
| `users/{uid}` | Profile | Client |
| `users/{uid}/integrations/meta` | Meta connection **metadata**: ad accounts, Pages (with Instagram ids), selections, expiry. No token | Backend on OAuth callback; client on account/Page selection |
| `serverSecrets/{uid}` | `meta.accessToken` + `expiresAt` | Backend only |
| `campaignCleanup/{day}` | One UTC day's cleanup run: `mode`, `checked`, and the `warned`, `deleted`, `due` and `failed` campaigns | Backend only (`src/lib/server/campaignCleanup.ts`) |
| `aiUsage/{day}_{model}_{uid}` | Per-user sharded AI usage for one model on one UTC day (`kinds.{write,fill,story,page}` + `people.{uid}`), aggregated per `(day, model)` on read (merges legacy unsharded `{day}_{model}` docs cleanly). No copy text | Backend only (`src/lib/server/aiUsage.ts`); read via `GET /api/ai/usage` |

Browser storage: the Drive token in `localStorage` (`mco.driveToken`, 55 min)
and mirrored into a `SameSite=Strict` cookie scoped to `/api/video-proxy`,
paired with an `HttpOnly`, HMAC-signed `mco_video_session` cookie minted by
`POST /api/video-proxy/session`.

---

## Flow 1 — Signing in and connecting

- **Sign-in** is a Firebase Google popup that also asks for the full Drive
  scope; the popup's Google access token is the **Drive token** (about an
  hour, no refresh token). When it lapses, Settings → Connections →
  Reconnect Drive opens the popup again.
- **Meta** (Settings → Connections → Connect): `startMetaOAuth` POSTs to
  `/api/auth/meta`, which signs a `state` holding the caller's uid (HMAC with
  the Meta app secret, 10 minutes, `oauthState.ts`), sets it as a CSRF cookie
  and returns the Facebook dialog URL. The callback (`/api/auth/meta/callback`)
  checks `state` against the cookie and its signature, takes the uid from it,
  exchanges the code via POST body for a long-lived token, stores the token
  with `setMetaToken`, writes the non-secret connection metadata directly to
  `users/{uid}/integrations/meta` server-side (`setMetaConnectionMetadata`),
  and redirects to `/?meta_connected=true` (no URL fragment). Page access
  tokens are never fetched.
- Scopes: `ads_read`, `ads_management`, `business_management`,
  `pages_read_engagement`, `pages_show_list`. **Changing the scope list means
  every user has to reconnect.**
- Routes get the token with `requireMetaToken(uid)`
  (`src/lib/server/metaAuth.ts`): **401 `TOKEN_EXPIRED`** → reconnect;
  **503 `TOKEN_STORE_UNAVAILABLE`** → Workload Identity / Firestore problem,
  reconnecting won't help. Disconnect (`DELETE /api/auth/meta`) deletes the
  stored token.

## Flow 2 — Building ads (Build Mode)

Campaign tabs across the top are shared Firestore documents. A reload reopens
the campaign you last had open in that browser (or the first tab). Opening one
acquires an **atomic soft lock** (`runTransaction`, 10 minutes, refreshed every
2) so two people don't overwrite each other; others see a view-only banner,
both edits and saves are blocked while locked, and Review hides Publish for
them (a published mark that can't be saved would let the ad be published
twice). Edits apply locally at once and save to Firestore after 3 seconds of
quiet (`src/app/page.tsx`), bound to the campaign ID they came from; the
screen's copy stays the truth until every save has landed. Pending edits flush before anything changes the
open campaign (switching, adding, closing or archiving a tab) and warn on tab
close. Pending saves queue per campaign (`useCampaigns`).

**Old campaigns delete themselves (opt-in).** A campaign nobody has opened or
edited for 6 months (latest of `updatedAt`, `lastOpenedAt`, `createdAt`;
reordering tabs doesn't count) is eligible for deletion, archived or not. From
14 days before, its tab and its Settings → Archived entry show "Deletes in N
days"; opening, editing or restoring it clears the tag and restarts the clock.
Deletion never occurs less than 14 days after its warning began. The rules live
in `src/lib/campaignRetention.ts`. On sign-in the app calls
`POST /api/campaigns/cleanup` in the background; the first call of each UTC day
claims `campaignCleanup/{day}` and runs, the rest return at once. The job
(`src/lib/server/campaignCleanup.ts`) starts warnings, and deletes only when
Settings → Archived has auto-delete turned on (`settings/global.autoDeleteOldCampaigns`,
off by default). Each write is conditioned on the read update time; at most 25
deletes per run. Published ads stay in Meta, `aiUsage` is untouched, and the
Storage thumbnail cache stays intact.

Build Mode has three tabs and a Palette panel (which holds the copywriter):

- **Assets** — paste a Drive folder URL; the app lists the images and videos
  directly in it (not subfolders), with pixel dimensions and durations from
  Drive. Thumbnails are cached in Firebase Storage.
- **Assembly** — the rows. Each row is one ad: assets (picked in order — the
  first asset leads), up to 5 primary texts and 5 headlines (dragged in from
  the Palette or copywriter, or typed straight into an empty slot), destination
  URL, CTA, ad type, and a name built from the naming template. Each copy
  column shows its filled slots plus one empty one (a carousel shows one
  headline per card and one primary text). Beside the angle name, a **ready
  check** (`rowIssues` in `src/lib/rowIssues.ts`, shown by
  `src/components/ReadyBadge.tsx`) says "Ready" or "N to fix" (missing type,
  creative, carousel under 2 cards, single-ad asset/type mismatch, missing
  angle/ad name, missing/invalid destination URL, missing primary text or
  headline, primary text over 2,200); each item jumps to its field.
  The Assembly Line has two views (remembered per browser, `mco.assemblyView`):
  **Focus** (default) shows the selected ad on the left (`FocusCreative.tsx`)
  with the Palette docked on the right (resizable bar, `mco.focusWidth`);
  **All ads** is the full list with the Palette starting folded.
- **Offline Ad Namer** — a standalone name builder for ads made outside this
  tool (copy to clipboard only).
- **Palette** — everything about copy, built around one **selected ad**. Three
  single-level tabs: **Copywriter** (default), **Top performers** (last 90
  days of the ad account's copy via insights `body_asset` / `title_asset`
  breakdowns, filterable by product name via Meta insights `filtering`;
  `topCopy.ts` merges identical copy and keeps the top spenders covering 80%
  of spend per type, up to 15, with spend-weighted ROAS; each card offers
  **Use**, **All ads**, and **Riff**), and **Library** (`ActivePalette.tsx`,
  `activePalette.ts`), which pairs an inline **Write your own** quick composer
  (add to this ad or all ads) with the campaign's Active copy list split into
  In use and Unused, with type/source/This ad filters, sorts (Most used,
  Newest, Top performance), and search from 15 cards. Headlines are blue and
  primary text orange everywhere (`src/components/copyType.ts`).
- **Copywriter** (`src/components/BuildMode/Copywriter/`) — a structured copy
  workbench kept in memory per campaign for the session. A live **Context
  Ribbon** at the top surfaces Settings (`Voice`, `Personas`, `Kill (N)` —
  clicking opens **Settings → Copywriter**) alongside **Campaign Context**
  (`Links`, `Notes`, and imported `winners`). The composer pairs output mode
  pills (**Fill empty**, **Primary text**, **Headlines**, **Story**), an
  **Auto-place** toggle, clickable combinable **Angle Preset chips** (built-in
  `FILL_ANGLES` plus custom team presets saved in **Settings → Copywriter**),
  and a single prompt/tweak textarea. Supports **Fill** for the selected ad,
  **Fill all empty (N)** sequential batch filling across every typed ad with
  open slots (with live progress and Stop), silent em-dash/en-dash removal (`RULES` +
  `sanitizeCopyPunctuation`), follow-up nudges (`Wilder`, `Safer`, `Shorter`,
  `More like top performers`), and collapsible **Earlier runs (N)** history.

  **Campaign Context** (`src/components/BuildMode/CampaignContext.tsx`) lives
  inside the Copywriter's collapsible drawer (staying mounted while closed so
  in-flight reads survive) and holds up to 5 links and free-text notes per
  campaign (copyable across campaigns).
  The server reads each link once (`POST /api/ai/copy` `pages`) and stores the
  result in `brief.contextPages`. Row landing pages are read on first write and
  refreshed after 7 days (or 10 minutes after a failure). Pages of 1,500+
  characters are condensed once into a structured fact sheet by `PAGE_MODEL`
  (`src/lib/ai/gemini.ts`); Google Drive/Docs/Slides/Sheets links are rewritten
  to export/download URLs (`src/lib/server/googleLinks.ts`) and PDFs (up to
  14 MB) are summarized directly as files. All outbound page fetches go through
  `fetchPublicPage` (`src/lib/server/safeFetch.ts`), which blocks private,
  loopback, link-local, metadata, and special IPv6 addresses on the resolved
  socket IP and every redirect hop.

  `/api/ai/copy` `write` streams from Gemini with `GEMINI_API_KEY`. Prompts are
  ordered for Gemini implicit prefix caching: system (rules, brand voice,
  personas, kill list), campaign context (notes, top performers, `<page>` fact
  sheets), conversation history (dropped in 6-turn blocks past 12 turns), and
  row + ask last. Kill-listed words are filtered out of parsed output. Team
  usage (tokens, cache hit share, estimated cost from `src/lib/ai/usage.ts`) is
  recorded per UTC day in `aiUsage` and shown in Settings → Usage.

Ad types (`src/types/ad-types.ts`, merged via `mergeAdTypes()`):

| Type | Assets | Publishes as |
|---|---|---|
| Multi-Media | up to 10 images + videos; same-name shapes auto-stack | one ad with `media_sourcing_spec` |
| Carousel | 2–10 cards; headline N pairs with card N; one primary text | `child_attachments` |
| Single Image / Single Video | up to 3 sizes of one creative (one per shape; first leads) | one size: `asset_feed_spec` + Advantage+ text variations; 2–3 sizes: placement asset customization (`buildPlacementSpec`) |

Flexible (`creative_asset_groups_spec`) is retired; legacy Flexible rows open
as Multi-Media (`retireFlexible`) and the publish route rejects `flexible`.

## Flow 3 — Review

Review Mode shows each row as a large card. On wide screens (1280px+) it uses
two columns: a feed-style preview on the left (`ReviewMode/AdPreview.tsx`) with
asset navigation and multi-media stacks below, and the ad details on the right:
ad name (with tooltip and copy button), a prominent top-of-card **Destination
URL + CTA** QC strip right above the copy panels, and all primary texts and
headlines below, with the same `ReadyBadge` as Build Mode. **Approve** and
**Request changes** (`ReviewActions.tsx`) sit in the header beside the stepper
(`A` and `C` shortcuts, disabled behind modals; `←`/`→` to navigate), and a
**Publish / Republish** split dropdown sits on the far right so teams can
publish newly reviewed ads or republish already-sent ads (current ad, all
reviewed ads, or pick a subset in Overview). Reviewers leave feedback
(`needs_changes`), builders reply (`pending`), reviewers **Approve**
(`reviewed`). Rows where the builder replied last sort first. Only reviewed
rows can be selected for publishing — a UI rule, not enforced server-side.

## Flow 4 — Publishing

In Review Mode, the header **Publish / Republish** control or selecting
reviewed rows in Overview opens the wizard (`src/components/PublishWizard/`):
four steps, then a results screen.

1. **Target** — a new campaign (named from the campaign naming template), or an
   existing one with an existing or new ad set.
2. **Configure** (new campaigns) — objective, optimisation goal, conversion
   event, pixel, daily budget, CBO or ad-set budget, special ad categories,
   start time, and 14 Advantage+ creative enhancement toggles (all on by
   default, sent as `degrees_of_freedom_spec`).
3. **Confirm creative** — per-ad URL/CTA overrides; multi-media rows show their
   stacks.
4. **Review & publish** — ads already sent (`lastPublishedAt`) are excluded by
   default unless "send them again" is ticked (pre-ticked when launched via
   Republish). Checks Meta and Drive connections (Drive needs 15+ minutes left
   on its token), then:
   - creates the campaign and ad set if needed (`/api/meta/campaign`,
     `/api/meta/adset`) — **always PAUSED**, countries from
     `DEFAULT_TARGET_COUNTRIES`, `age_min` from Settings (fallback
     `DEFAULT_AGE_MIN` = 18), dropped for housing/employment/financial. If the
     campaign succeeds but the ad set fails, the wizard switches to that
     campaign while preserving the user's ad-set settings so retry adds the ad
     set without creating a duplicate campaign;
   - publishes ads **three at a time** (`PUBLISH_CONCURRENCY`), and up to four
     assets per ad (`ASSET_CONCURRENCY`), with **one upload and one video-ready
     wait per Drive file per batch** (`transferOnce`, `readyOnce`). Per asset:
     1. **transfer** Drive → Meta (`/api/meta/upload/from-drive`): images to
        `/adimages`, videos ≤ 50 MB to `/advideos`, videos > 50 MB via the
        optional transcode Cloud Function;
     2. **wait for video processing** once per video (`/api/meta/video-ready`,
        up to 4 min × 3 attempts ≈ 12 min), then **create the ad**
        (`/api/meta/publish/ad`) PAUSED with `instagram_user_id` from the
        selected Page. Multi-media and multi-size single ads are read back and
        compared; shortfalls surface as **"Published — check"** warnings;
     3. **rename** the Drive file to the ad name (`AdName.jpg`, `AdName_1.jpg`,
        `AdName_1_1x1.jpg`, or `AdName_9x16.jpg`) *after* Meta confirms the ad,
        so failed publishes never leave Drive files renamed; only the first
        confirmed row sharing a file renames it (`renameClaims`).
   - Hitting a Meta rate limit (codes 4, 17, 32, 613, 80000–80014) halts new
     ads immediately and marks remaining ads "Not started". Stop finishes ads
     in flight, except ones still waiting on Meta to process a video.
   - Each published ad incrementally saves `lastPublishedAt` and `metaAdId` to
     Firestore right away, before the Drive renames (no data loss if the tab
     closes mid-batch).

Every Meta error is logged with its full envelope (`fbtrace_id`, subcode,
user message, payload) via `serializeMetaError` (`src/lib/logger.ts`), tagged
with a short `sid`.

---

## Rules that keep it working

- **Everything is created PAUSED.** The campaign, ad-set and ad routes all
  hardcode it, whatever the request says. A human turns things on in Ads
  Manager.
- **Ids from the browser are checked before they go into a URL**
  (`src/lib/server/ids.ts`).
- **Asset order is meaning.** First asset leads; carousel cards pair with
  headlines by position. Never re-sort `row.assets`.
- **Multi-media stacks come from file names and pixel sizes** (`buildStacks`),
  never stored.
- **The Graph API version is pinned in three places:**
  `src/lib/meta/constants.ts`, `functions/transcode-and-upload/src/index.ts`,
  and `scripts/probe-multi-media.mts`.
- **Saved ad-type settings are merged** via `mergeAdTypes()`.
- **Settings are team-wide** (`settings/global`), last writer wins.
- **The allowlist exists three times** — Vercel env vars, `firestore.rules` and
  `storage.rules`.

## Where to look when changing…

| You're changing… | Start at |
|---|---|
| How an ad type is built for Meta | `src/app/api/meta/publish/ad/route.ts`, [META_API.md](META_API.md) |
| Multi-media stacking, naming, or single-ad sizes | `src/lib/meta/multiMedia.ts`, `scripts/test-multi-media.mts` |
| The wizard's steps or defaults | `src/components/PublishWizard/` (`index.tsx` holds defaults and `publishOneAd`) |
| Campaign / ad-set fields | `src/app/api/meta/campaign/route.ts`, `src/app/api/meta/adset/route.ts`, `src/lib/config/deployment.ts` |
| Meta OAuth, scopes, token storage | `src/app/api/auth/meta/`, `src/lib/server/metaTokenStore.ts`, `oauthState.ts`, `metaAuth.ts` |
| Who can sign in / use the API | `src/lib/server/verifyAuth.ts`, `firestore.rules`, `storage.rules`, Vercel env |
| Drive listing, renames, transfers | `src/lib/google/driveService.ts`, `src/app/api/drive/rename/`, `src/app/api/meta/upload/from-drive/` |
| The copywriter (model, prompt, page reading, usage) | `src/lib/ai/gemini.ts`, `src/lib/ai/prompts.ts`, `src/lib/ai/usage.ts`, `src/app/api/ai/copy/route.ts`, `src/lib/server/safeFetch.ts`, `scripts/test-copywriter.mts` |
| Which imported Top performers are kept | `src/lib/meta/topCopy.ts`, `scripts/test-top-performers.mts`, `src/app/api/meta/top-performers/route.ts` |
| Ad types and limits | `src/types/ad-types.ts` |
| Rows, slots, ready checks, review state | `src/components/BuildMode/AssemblyLine/`, `src/components/ReviewMode/`, `src/lib/rowIssues.ts`, `src/types/index.ts` |

## Glossary

| Term | Meaning |
|---|---|
| Ad account (`act_…`) | Where Meta campaigns and spend live; chosen in Settings → Connections |
| Advantage+ enhancements | Meta's automatic creative tweaks (text variations, cropping, animation…); the wizard's 14 toggles |
| ASC / AAC | Advantage+ Shopping / App campaigns — Meta's automated campaign types, no longer creatable through the API |
| CBO | Campaign budget optimisation: the budget sits on the campaign, not the ad set |
| DOF | `degrees_of_freedom_spec` — the part of a creative that opts in to Advantage+ enhancements |
| `fbtrace_id` | Meta's id for one failed request; quote it when asking Meta support |
| `promoted_object` | What an ad set optimises for — a pixel event or a Page |
| `sid` | The short id on every log line of one publish request |
| Stack | Shapes of one creative (1:1, 9:16…) grouped in a Multi-Media ad so Meta serves the right one per placement |
| WIF | Workload Identity Federation — how the server gets Google credentials without a key file |
