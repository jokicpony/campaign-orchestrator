# Campaign Orchestrator — Project Conventions

A Next.js app where a team builds Meta ads from Google Drive creative and
AI-assisted copy, reviews them, and publishes them through the Meta Marketing
API — always PAUSED. Firestore is the shared workspace; secrets stay
server-side. Each deployment is one team's own instance (see docs/SETUP.md).

## Start here

- `docs/ARCHITECTURE.md` — the pieces, who can do what, the data model, and
  the build → review → publish flows. Read it before changing
  `src/app/api/`, `src/lib/server/` or `src/components/PublishWizard/`.
- `docs/META_API.md` — what each ad type sends to Meta and the rules Meta
  enforces. Read it before touching `src/app/api/meta/` or `src/lib/meta/`.
- `docs/OPERATIONS.md` — users, credentials, upgrading, troubleshooting, known
  issues, and design decisions (read those before proposing to undo one).
- `CONTRIBUTING.md` — what to run before a pull request.

## Working on this project

- **Before committing:** `npm run lint`, `npx tsc --noEmit`, `npm test` and
  `npm run build`. GitHub Actions CI (`.github/workflows/ci.yml`) runs lint,
  typecheck, all 9 offline test suites, and the Cloud Function build on push
  and PRs. One concern per pull request.
- **Meta calls require production or ADC.** Workload Identity only works on
  the production deployment, so Meta calls (503) fail on previews, and locally
  unless your ADC can read Firestore (with `GCP_PROJECT_ID` set). The
  copywriter needs only `GEMINI_API_KEY`, so it works anywhere the key is set.
  Everything publishes PAUSED, so a test publish is safe; say what to check in
  Ads Manager afterwards.
- **Meta is the fragile part.** Log the full error envelope
  (`serializeMetaError`), prefer `validate_only` probes
  (`scripts/probe-multi-media.mts`) before changing a payload, and read back
  what Meta stored when it matters.
- **Never weaken the security model**: the Meta token and the Gemini key
  never reach the browser, request bodies from the browser, or client-readable
  Firestore docs (the server may pass the Meta token on to the transcode
  function); no service-account key files; gates fail closed. The Drive token
  is different by design — it comes from the sign-in popup, lives in the
  browser, and is sent to the Drive routes as `googleAccessToken`.
- **Built for a small, trusted team.** Fix bugs and real UX pain; don't add
  roles, multi-tenant features or new infrastructure without a concrete need.
- **No deployment-specific values in code** beyond `src/lib/config/deployment.ts`
  and the allowlist in `firestore.rules` / `storage.rules` — no company names,
  IDs or emails.
- **Keep the docs true.** If a change alters behaviour described in the
  README, `docs/` or here, update them in the same commit. New hard-won lessons
  go in Gotchas below.
- Commit subjects: `feat:`, `fix:`, `ui:`, `refactor:`, `docs:`, `chore:`,
  under 72 characters.

## Tech Stack

Next.js 16 (App Router) + React 19, TypeScript strict, Tailwind CSS 4, Framer
Motion, Firebase client SDK (Auth, Firestore, Storage — no Admin SDK), Google
Drive API v3, Meta Graph API v25, Vercel AI SDK (Gemini only, one team key),
hosted on Vercel; one GCP Cloud Function for large-video transcoding.

## Directory Structure

```
src/
  app/
    page.tsx       — the whole app shell: campaign tabs, Build/Review, autosave
    api/           — server routes: meta/* (publish/ad, video-ready, upload, …),
                     auth/meta, ai/*, drive/rename, thumbnail*, video-proxy/*,
                     campaigns/cleanup
  components/
    BuildMode/     — AssemblyLine (AdRow + AdNamingDrawer + AdRowCompactAsset + FocusCreative; Focus or All ads),
                     Copywriter (Copy Workbench: live Context Ribbon, collapsible CampaignContext drawer,
                     mode pills, angle presets, Fill & Fill all empty), AssetLibrary (Drive),
                     Offline Ad Namer (AdNamer.tsx), Palette (single-level tabs: Copywriter | Top performers |
                     Library [inline Write own + Active]), CopyTarget (Use)
    ReviewMode/    — ReviewCard (feed preview + top URL/CTA QC strip), ReviewActions, comment threads, Publish/Republish
    PublishWizard/ — the 4-step publish flow + results; index.tsx holds publishOneAd
    Settings/      — SettingsModal (supports initialTab) + Connections, Ad Setup (NamingTemplateEditor), Copywriter, Usage, Archived
    MediaStacks.tsx — multi-media stack visual
    ReadyBadge.tsx  — "Ready" / "N to fix" beside an ad name (Build and Review)
    SingleSizes.tsx — a single ad's sizes and their placements
    copyType.ts    — headline (blue) / primary text (orange) colors, used everywhere copy shows
  lib/
    meta/          — metaGraph (Graph client + errors), constants (API version), adCreatives (creative specs),
                     publishHelpers (upload/ready/rename), multiMedia (stacks + payload), topCopy (Top performers),
                     videoChecker (a batch's video waits), metaUsage (rate-limit headers), metaPacer (batch pacing)
    server/        — verifyAuth, metaAuth, metaTokenStore, metaVideo, metaUsage, gcpFirestore, safeFetch (public pages only),
                     streamBody, videoProxySession, oauthState, ids, aiUsage, campaignCleanup
    firebase/      — client Firestore + settings + thumbnail cache
    google/        — Drive listing and helpers
    ai/            — Gemini model, prompts, page text, row context, client stream, usage (prices, cost)
    config/        — deployment.ts (age floor, countries)
    activePalette.ts — Active's usage per ad, In use / Unused split, filters and sorts
    rowIssues.ts   — the ready check: what still stops an ad from publishing (ReadyBadge shows it)
    campaignRetention.ts — when an idle campaign warns and deletes (tags + cleanup job)
    url.ts         — safe http(s) URL validation for clickable links
  types/           — index.ts (rows, settings), copywriter.ts, ad-types.ts
functions/transcode-and-upload/ — Cloud Function (deployed separately with deploy.sh)
scripts/           — test-multi-media.mts, test-ad-creatives.mts,
                     test-security-primitives.mts, test-copywriter.mts,
                     test-top-performers.mts, test-request-ids.mts,
                     test-active-palette.mts, test-campaign-retention.mts,
                     test-row-issues.mts, test-row-sync.mts,
                     test-meta-calls.mts (npm test),
                     migrate-rows-to-subcollection.mjs (optional legacy backfill),
                     probe-multi-media.mts (live Meta probe)
firestore.rules    — client access rules + team allowlist (deploy by hand)
storage.rules      — thumbnail-cache rules, same allowlist (deploy by hand)
```

## Key Patterns

- **Server routes authenticate with `requireAuth`** (Firebase ID token +
  allowlist) and get the Meta token with `requireMetaToken(uid)`. The client
  calls them through `authedFetch`. Never accept a Meta token or AI key from
  a request body.
- **Team settings are one Firestore document**, `settings/global`, loaded by
  `useGlobalSettings` and saved whole from the Settings modal.
- **Rows live in a subcollection** (`campaigns/{id}/rows/{rowId}`, ordered by
  `position`); parent docs hold metadata, brief, palette, `rowsStorage: 'subcollection'`,
  and denormalized `rowCount`/`publishedRowCount`. `listAllCampaigns()` reads
  parent docs only and `getCampaign(id)` hydrates rows on demand; `updateCampaign`
  diffs against the last committed snapshot (`src/lib/firebase/rowSync.ts`) and
  writes only changed/reordered/deleted row docs in chunked batches (legacy
  campaigns with embedded `rows[]` migrate automatically on first edit or via
  `scripts/migrate-rows-to-subcollection.mjs`). `page.tsx` debounces saves (3 s)
  bound to the originating campaign ID. Call `flushPendingSave()` before anything
  that changes the active campaign. The screen's copy (`localCampaignState`) is
  the truth until every save has landed (`hasPendingEdits`); change rows through
  `debouncedSave`, never a bare `updateCampaign`.
- **Ids from the browser go through `isMetaId` / `isDriveFileId`**
  (`src/lib/server/ids.ts`) before they're put into a Graph or Drive URL path.
- **No external state management** — React hooks and props.

## Commands

```bash
npm run dev     # dev server (http://localhost:3000)
npm run build   # production build
npm run lint    # ESLint
npm test        # 11 offline test suites (Node 22.6+)
npx firebase-tools deploy --only firestore:rules,storage --project <your-project-id>
node --experimental-strip-types --no-warnings scripts/probe-multi-media.mts <cmd> --from-firestore <name>
                # live Meta probe — validate/matrix create nothing; create makes one PAUSED ad
PROJECT_ID=<your-project-id> bash functions/transcode-and-upload/deploy.sh
```

## Gotchas

Things that aren't obvious from the code but cost time when forgotten.

### Meta

- **"ASC" is a standard `OUTCOME_SALES` campaign.** API creation of ASC/AAC was
  removed in v25; don't re-add `smart_promotion_type`.
- **`asset_feed_spec` needs `optimization_type: DEGREES_OF_FREEDOM`**, or the
  ad set turns into legacy Dynamic Creative (one ad per ad set).
- **Reads don't show what you wrote.** Stored ads from the retired Flexible
  type (`creative_asset_groups_spec`, write-only) read back as multi-media
  items. Use a targeted read-back (as multi-media does), not a creative dump,
  to verify.
- **Flexible is retired.** Don't re-add it: Multi-Media replaced it, saved
  Flexible rows open as Multi-Media (`retireFlexible`), and the publish route
  rejects `flexible`.
- **Multi-media:** max 10 media counting every stack member; the primary must
  appear in both `object_story_spec` and `media_sourcing_spec`; videos can't
  carry `group_id`; every video needs `thumbnail_url`; Meta may add its own
  `related_media`/`gen_ai` items, so compare only `source: "multi_media"`.
- **Videos must finish processing** before an ad can use them — the wizard
  waits once per video per batch (`readyOnce` → `/api/meta/video-ready`, up to
  4 minutes per attempt, up to 3 attempts ≈ 12 minutes). Polling per-ad trips
  Meta's per-user rate limit (code 17). A video's `picture` is 160×160; use the
  preferred one from `/{video}/thumbnails`.
- **Rate limits** (codes 4, 17, 32, 613, 80000–80014, `isMetaRateLimit`)
  clear by waiting; retrying keeps the window full. A batch that hits one
  starts no new ads and marks the rest "Not started".
- **Instagram identity** = the selected Page's `instagram_business_account.id`
  as `instagram_user_id`. Not `/instagram_accounts`, not `ig_id`.
- **"Invalid parameter" alone says nothing**: Meta's reason is in
  `error_user_title`/`error_user_msg` and the subcode. The publish results
  show them (and code, subcode, fbtrace_id) under each failed ad.
- **Detect token errors by code** (190/102 via `MetaGraphError`), not message
  text.
- **Changing OAuth scopes forces every user to reconnect Meta.**
- **The Graph version is pinned in three places**: `src/lib/meta/constants.ts`,
  `functions/transcode-and-upload/src/index.ts` (redeploy the function to
  change it), and `scripts/probe-multi-media.mts`.
- **With CBO, the ad set must have no budget and no `bid_strategy`**; without
  CBO the campaign needs `is_adset_budget_sharing_enabled`.
- **Housing/employment/financial** ad sets omit age/gender and send
  `targeting_automation.advantage_audience`.
- **curl probes:** pass `-g` or `--data-urlencode` for nested `fields={…}`, or
  the nested fields silently vanish.

### Publishing and Drive

- **Asset order is meaning**: the first asset leads the ad; carousel card N
  pairs with headline N (blank slots stay `''`, never compacted). The picker
  keeps click order — don't sort `row.assets`.
- **Drive renames happen after Meta confirms the ad.** Failed publishes never
  rename Drive files. The extension comes from the real Drive name
  (`originalName`). When several rows in a batch share a file, only the first
  confirmed row renames it (`renameClaims`).
- **Multi-media stacks are recomputed from names and pixel sizes**
  (`buildStacks`), never stored. The rename (`AdName_1_1x1`) is designed to read
  back into the same stacks. Drive dimensions ignore EXIF rotation.
- **Single Image/Video take up to 3 sizes**, one per shape, the first leading;
  `singleAdSizes` decides what publishes and where (9:16 → Stories & Reels,
  4:5 → Feed, 1:1 → Feed or everything else). Two or more sizes publish with
  placement asset customization (`buildPlacementSpec`), never as multi-media.
  Several texts need Ads Manager's label shape: each rule names its own
  `body_label`/`title_label` and every text carries all of them; otherwise Meta
  rejects with subcode 1885878. Changing type never drops assets.
- **One upload per Drive file per batch** (`transferOnce` in the wizard).
- **Shared Drives need `supportsAllDrives=true`** on every Drive call.
- **`maxDuration = 300`** on the publish and upload routes needs Vercel Pro.
- **Stop mid-publish** finishes ads in flight, except ones still waiting on
  Meta to process a video (they end as "Stopped before publishing");
  campaigns and ad sets already created stay in Meta.
- **Each ad's published mark saves the moment Meta confirms it**
  (`onPublishComplete` → `saveNow`), before the Drive renames. Review hides
  Publish while a teammate holds the campaign lock, because the marks
  couldn't be saved and a republish would duplicate the ads.

### Firebase, auth and settings

- **Workload Identity is production-only.** 401 `TOKEN_EXPIRED` means
  reconnect Meta; 503 `TOKEN_STORE_UNAVAILABLE` means WIF/Firestore is
  unreachable — don't tell the user to reconnect. Locally, leave the WIF
  vars unset so ADC is used, and set `GCP_PROJECT_ID` (otherwise ADC uses
  gcloud's default project and the token store 503s).
- **The allowlist lives three times**: env vars (`AUTHORIZED_*`),
  `firestore.rules` and `storage.rules`. An empty allowlist denies everything
  in production. Rules deploy by hand (`firebase.json` points the CLI at both
  files). Removing a person means disabling their Firebase Auth user — a domain
  allowlist alone can't.
- **`/api/auth/meta` is POST-only** — start OAuth with `startMetaOAuth()`.
  The callback takes the uid from the HMAC-signed `state` (`oauthState.ts`)
  and writes connection metadata server-side.
- **`NEXT_PUBLIC_*` values are baked in at build** — redeploy after changing.
- **Ad-type settings must go through `mergeAdTypes()`**; a saved list used to
  replace the defaults and hid new types.
- **All settings are team-wide** (`settings/global`, `src/lib/firebase/firestore.ts`).
  `users/{uid}` holds only a profile and the Meta connection metadata.
- **Firestore reads wait for sign-in.** Firebase restores auth asynchronously,
  so `useGlobalSettings` loads per uid rather than at mount.
- **Firebase pins an old `@grpc/grpc-js`**; `overrides` in `package.json` lift
  it (and `google-gax`'s unused `rimraf`/`glob`). Never run
  `npm audit fix --force` (it downgrades Firebase).
- **`tsconfig.json` excludes `functions/` and `scripts/`** — including them
  breaks the Vercel build.
- **Idle campaigns delete themselves** after 6 months (`campaignRetention.ts`,
  first sign-in each day) once switched on in Settings → Archived. Activity is
  `updatedAt` or `lastOpenedAt`, so non-user writes (tab reorder, locks) must
  not bump `updatedAt`. Deletion waits 14 days after `deletionWarnedAt`.
- **`video-proxy`** authenticates with both the `SameSite=Strict`
  `mco_drive_token` cookie and an `HttpOnly`, HMAC-signed `mco_video_session`
  cookie minted by `POST /api/video-proxy/session` (`requireAuth`), and rejects
  cross-site `Sec-Fetch-Site` when present (older Safari omits it).

### AI

- **Gemini only, no temperature.** Gemini 3+ ignores temperature; steer with
  words. Thinking is set to `low` (`thinkingOptionsFor`); the route retries
  without it on a 400.
- **Model ids go stale** — preview models get shut down, old ids 404. Every id
  lives in `src/lib/ai/gemini.ts` (copy choices, fallback, and page model).
  Settings → Copywriter shows which models the key can use. Add a new model's
  price to `src/lib/ai/usage.ts`.
- **Keep the prompt prefix stable** — Gemini's implicit cache only reuses an
  identical prefix: system, then campaign context, then history, row last.
  History drops old turns in blocks (`historyWindow`), never two per ask, for
  the same reason.
- **Settings → Usage costs come from `src/lib/ai/usage.ts`**, a dated price
  list from Google's pricing page; update it when prices or models change.
  Usage is recorded server-side per UTC day in `aiUsage`.
- **Read `fullStream`, not `textStream`** — `textStream` drops error parts, so
  a failed call looks like an empty answer.
- **Stream parsing must buffer across reads**, or output is silently
  truncated. Options are split on `---`. Keep blank lines inside a piece
  (paragraphs) and `whitespace-pre-wrap` wherever copy shows.
- **Context pages go through `fetchPublicPage`** (`safeFetch.ts`): it checks
  the address actually connected to, on every redirect. Never swap it for plain
  `fetch`.
- **The kill list is enforced on the output**, not just in the prompt.
- **Em dashes & en dashes are stripped silently** (`RULES` +
  `sanitizeCopyPunctuation` in `src/lib/ai/prompts.ts`; numeric ranges like
  `28–45` become `28-45`).
- **Custom angle presets:** team presets live in
  `settings/global.copyPresets` (Settings → Copywriter) and combine with the
  workbench tweak box (`combineDirection`).
- **`Fill all empty` shares context across rows**: sequential batch fill reuses
  fetched context pages and reads latest `rowsRef` between rows so `teamPicks`
  includes copy just placed into earlier ads.
- **Length rules must agree**: the prompt's primary text lengths (`RULES` and
  `fillVariety` in `prompts.ts`: 125 by default, long-form 800–2,000), the
  row's quiet past-125 note and red past 2,200 (`META_CHAR_LIMITS`), and the
  Review preview's "See more" cut.
- **Pages are summarized once, when read** — the page model turns each page
  into a fact sheet stored as its `text` (`summarized: true`), never per write.
  Page text always sits inside `<page>` tags as data.
- **Google share links are viewers, not content.** Drive/Docs/Slides/Sheets
  links are rewritten to export/download URLs (`googleLinks.ts`) before
  `fetchPublicPage`; PDFs are summarized directly as files. Files must be
  shared as "Anyone with the link"; folders are refused.
