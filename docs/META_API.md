# Meta API — what we send and why

The Marketing API is the most fragile part of the app: Meta changes formats,
deprecates fields and rewrites stored ads. This is what the publish path sends
for each ad type, the rules Meta enforces, and what we learned probing it. How
publishing fits into the app is in [ARCHITECTURE.md](ARCHITECTURE.md#flow-4--publishing).

Graph API **v25.0**, pinned in `src/lib/meta/constants.ts` (and separately in
`functions/transcode-and-upload/src/index.ts` and `scripts/probe-multi-media.mts`).
Check the [version changelog](https://developers.facebook.com/docs/graph-api/changelog/versions/)
for version sunset dates.

## Campaigns and ad sets

`src/app/api/meta/campaign/route.ts`, `src/app/api/meta/adset/route.ts`.

- **Status is always PAUSED.**
- **"Advantage+ Shopping (ASC)" in the wizard is a standard `OUTCOME_SALES`
  campaign.** Meta removed ASC/AAC creation from the API in v25
  (`smart_promotion_type` is gone). Don't re-add it.
- `is_adset_budget_sharing_enabled` is required when the campaign doesn't use
  campaign budget (CBO); it's hardcoded `false`. With CBO on, the ad set must
  have **no** budget and no `bid_strategy`. Budgets are in cents.
- Targeting: countries from `DEFAULT_TARGET_COUNTRIES` (`['US']`,
  `src/lib/config/deployment.ts`), `age_min` from Settings → Ad Setup →
  Audience Defaults (fallback `DEFAULT_AGE_MIN` = 18), clamped to 13–65.
- **Special ad categories:** `FINANCIAL_PRODUCTS_SERVICES` (was `CREDIT`),
  `EMPLOYMENT`, `HOUSING`, `ISSUES_ELECTIONS_POLITICS` (was `SOCIAL_ISSUES…`).
  Campaigns also send `special_ad_category_country`. Housing, employment and
  financial ad sets omit age/gender and send
  `targeting_automation.advantage_audience`. Meta may report `"NONE"` as a
  category — ignore it.
- `VALUE` (ROAS) optimisation needs a pixel `promoted_object`; non-Sales
  objectives use a Page `promoted_object`. Incremental attribution exists only
  for Sales; Awareness/Engagement need a 1-day-click `attribution_spec`.

## Media upload

`src/app/api/meta/upload/from-drive/route.ts` — server-to-server, the browser
never touches the file.

- **Images:** downloaded from Drive (`supportsAllDrives=true`, 30 MB streaming
  cap), POSTed to `/act_<id>/adimages` → `hash`. Identical bytes give the same
  hash, even under different names.
- **Videos ≤ 50 MB:** streamed from Drive (up to 200 MB fallback cap if no
  transcode function is configured) and POSTed to `/act_<id>/advideos`.
- **Videos > 50 MB:** sent to the transcode Cloud Function with an `x-api-key`
  (`TRANSCODE_API_KEY`). It streams from Drive to disk (1 GiB cap), re-encodes
  (H.264, `yuv420p`, bounded to 1920×1080 preserving portrait or landscape
  aspect ratio, AAC, faststart) and uploads to Meta in chunks with the user's
  tokens, which the request carries — the function has no Google or Meta
  credentials of its own. Without `VIDEO_TRANSCODE_FUNCTION_URL` every video
  takes the direct path.
- **Two-phase batch publish.** To stay under Meta's Development-tier rate
  limits without wasting polling calls, the wizard splits a batch into two
  phases: (1) **Uploading Media** — uploads all unique videos across the batch
  strictly one at a time (so Meta processes earlier videos in the background
  while later ones upload/transcode), followed by unique images two at a time;
  (2) **Publishing Ads** — publishes ads one at a time using the uploaded
  media.
- **Videos must finish processing before an ad can use them.** The wizard runs
  one checker per batch (`src/lib/meta/videoChecker.ts`): every 10 s it asks
  `/api/meta/video-ready` about one video still processing (a single Graph call
  using `fields=status,picture,thumbnails{id,is_preferred,uri}`), rotating
  through them, and when one is ready it checks the next straight away. Because
  Phase 1 uploads videos serially first, earlier videos are usually ready on
  the very first check; each video gets up to 12 minutes. The thumbnails go to
  the publish route with the ad, which reads only videos it got no Meta CDN
  thumbnail for (and waits up to 4 minutes for those). A Graph error (such as
  a rate limit) stops the wait immediately. A video that reports *failed
  processing* or *expired* must be re-uploaded; retrying won't help. The
  thumbnail is the `is_preferred` one from `thumbnails` — the video's `picture`
  is only 160×160.
- **Rate limits & pacing.** Code 17 (subcode 2446079) is Meta's Ads Management
  score per app and ad account: reads cost 1 point, writes 3, capped at 60 per
  5 minutes on the Development tier and 9,000 on Standard. Every Graph
  response's usage headers go through `noteMetaUsage`
  (`src/lib/server/metaUsage.ts`) — including chunked video uploads in
  `functions/transcode-and-upload`. Routes wrapped in `withMetaUsage` return
  `x-meta-usage` to the browser (shared across picker calls and back-to-back
  batches), and `metaPacer.ts` serializes calls past 50% and pauses to let the
  5-minute window drain past 75%.

## Ads, by type

All created with `POST /act_<id>/ads`, status PAUSED, `page_id` and
`instagram_user_id` in `object_story_spec`, UTM parameters in
`creative.url_tags` (never appended to the link, leading `?` stripped), and the
wizard's Advantage+ toggles as
`degrees_of_freedom_spec.creative_features_spec.<feature>.enroll_status = OPT_IN`.
Meta fills every toggle we don't send with an explicit `OPT_OUT`.

**Instagram identity:** `instagram_user_id` is the selected Page's
`instagram_business_account.id` (`src/lib/meta/client.ts`). Not the ad
account's `/instagram_accounts`, not `ig_id`.

### Multi-Media (`multi_media`)

What Ads Manager calls **"Single image or video" with uploaded media**: one ad,
up to 10 images and videos, Meta picks per placement. Public docs:
[multi-media ads](https://developers.facebook.com/documentation/ads-commerce/marketing-api/ad-creative/multi-media-ads).
Builder: `buildMediaSourcingSpec` in `src/lib/meta/multiMedia.ts`.

```jsonc
{
  "object_story_spec": {
    "page_id": "…", "instagram_user_id": "…",
    // the row's FIRST asset; it must also appear in media_sourcing_spec
    "link_data": { "link": "…", "image_hash": "<H1>", "call_to_action": {…} }
    // or "video_data": { "video_id": "<V1>", "image_url": "<thumb>", "call_to_action": {…} }
  },
  "media_sourcing_spec": {
    "images": [
      { "hash": "<H1>", "source": "multi_media", "opt_in_status": "opt_in",
        "group_id": "<uuid A>", "variant_types": ["SQUARE"] },
      { "hash": "<H2>", "source": "multi_media", "opt_in_status": "opt_in",
        "group_id": "<uuid A>", "variant_types": ["FULLSCREEN_VERTICAL"] }
    ],
    "videos": [{ "video_id": "<V1>", "original_video_id": "<V1>", "source": "multi_media",
                 "opt_in_status": "opt_in", "thumbnail_source": "generated_default",
                 "thumbnail_url": "<thumb>" }],
    "bodies": [{ "text": "…" }],   // primary texts 1–5
    "titles": [{ "text": "…" }]    // headlines 1–5
  },
  "degrees_of_freedom_spec": {…},
  "url_tags": "…"
}
```

**Stacks.** Ads Manager groups shapes of one creative into a stack: images
sharing a client-generated UUID `group_id`, each tagged with its
`variant_types`. We build stacks automatically:

- Shape comes from the file's **pixel dimensions** (Drive metadata):
  width/height < 0.7 → `FULLSCREEN_VERTICAL` (9:16), < 0.9 → `VERTICAL` (4:5),
  ≤ 1.1 → `SQUARE`, else `HORIZONTAL`.
- Membership comes from **file names** that match apart from a shape tag
  (`Spring_1x1` + `Spring_9x16`; also `1080x1920`, `4-5`, `square`, `story`,
  `vertical`…). A looser second pass pairs still-lone images that match apart
  from version words (`Hero_V1` square + `Hero_V2` 9:16); it never joins a
  stack the exact pass made and ignores numbered files and Canva `(1)` copies.
- One image per shape per stack. Videos never stack (Meta rejects `group_id`
  on videos). Images without dimensions stand alone.
- The publish rename writes `AdName_<stack>_<1x1|9x16|4x5|wide>`, which reads
  back into the same stacks.
- **Known mis-pair:** two different concepts named only by version (`X_V1`
  square, `X_V2` vertical) stack together. Visible on the wizard's confirm
  step.

**Limits:** 10 media, counting every shape in a stack (matches Ads Manager's
count); duplicates are dropped before the cap; every video needs a thumbnail.

**Read-back.** After creating the ad, the route reads
`creative{media_sourcing_spec}` and compares our `source: "multi_media"` items
and stack count with what it sent. Meta may add its own `related_media` /
`gen_ai` items in Ads Manager. Any shortfall or failed read-back becomes a
warning shown as **"Published — check"**.

### Flexible (`flexible`) — retired

Earlier versions published Flexible ads through `creative_asset_groups_spec`, a
write-only shim Meta converts into multi-media items. Multi-Media replaced it;
legacy Flexible rows open as Multi-Media (`retireFlexible`) and the publish
route rejects `flexible`.

### Carousel (`carousel`)

`object_story_spec.link_data.child_attachments`, 2–10 cards,
`multi_share_end_card: false`. Card N = asset N + headline N; a blank headline
slot stays `''` (cards never borrow a neighbour's headline). Only primary text
1 is published. Video cards use `picture` for the thumbnail. If any card's
upload fails, the whole ad fails.

### Single Image / Single Video (`single_image`, `single_video`)

**One size:** two steps: create an AdCreative with `object_story_spec`
(`link_data` or `video_data`) plus `asset_feed_spec` `{bodies, titles,
optimization_type: "DEGREES_OF_FREEDOM"}` for text variations, then the ad.
**Without `optimization_type: DEGREES_OF_FREEDOM`, `asset_feed_spec` makes the
ad set legacy Dynamic Creative, which allows only one ad.**

**Up to 3 sizes.** A row can hold one size per shape; `singleAdSizes`
(`src/lib/meta/multiMedia.ts`) picks them (the first asset leads; extras must
be the same media type with a known, new shape) and assigns placements. Feed
takes 4:5, else 1:1, else 9:16, and wide only when it's the only other shape.

| Sizes | 9:16 | 4:5 | 1:1 | Wide |
|---|---|---|---|---|
| 9:16 + 4:5 | Stories & Reels | Feed & everything else | | |
| 9:16 + 1:1 | Stories & Reels | | Feed & everything else | |
| 9:16 + 4:5 + 1:1 | Stories & Reels | Feed | Everything else | |
| 4:5 + wide | | Feed & everything else | | Right column & search (images), in-stream (videos) |
| 9:16 + wide | Feed & everything else | | | Right column & search (images), in-stream (videos) |

Multi-size singles publish inline (one `POST /ads`) with **placement asset
customization**, built by `buildPlacementSpec`.

```jsonc
"object_story_spec": { "page_id": "…", "instagram_user_id": "…" },   // no link_data / video_data
"asset_feed_spec": {
  "images": [{ "hash": "<H1>", "adlabels": [{ "name": "size_1" }] }, …],
  // or "videos": [{ "video_id": "<V1>", "thumbnail_url": "…", "adlabels": [{ "name": "size_1" }] }, …]
  // every text carries every rule's label, so each placement rotates all of them
  "bodies": [{ "text": "…", "adlabels": [{ "name": "body_r1" }, { "name": "body_r2" }] }, …],   // up to 5
  "titles": [{ "text": "…", "adlabels": [{ "name": "title_r1" }, { "name": "title_r2" }] }, …],
  "link_urls": [{ "website_url": "…" }], "call_to_action_types": ["SHOP_NOW"],
  "ad_formats": ["SINGLE_IMAGE"],            // or SINGLE_VIDEO
  "optimization_type": "PLACEMENT",
  "asset_customization_rules": [
    { "customization_spec": { "publisher_platforms": ["facebook", "instagram"],
        "facebook_positions": ["story", "facebook_reels"], "instagram_positions": ["story", "reels"] },
      "image_label": { "name": "size_2" },   // video_label for videos
      "body_label": { "name": "body_r1" }, "title_label": { "name": "title_r1" }, "priority": 1 },
    { "customization_spec": {}, "image_label": { "name": "size_1" },   // catch-all
      "body_label": { "name": "body_r2" }, "title_label": { "name": "title_r2" }, "priority": 2 }
  ]
}
```

- Feed rules use `facebook_positions: ["feed"]`, `instagram_positions:
  ["stream"]`; a wide size gets `right_hand_column` + `search` (images) or
  `instream_video` (videos). The catch-all (empty `customization_spec`) goes
  to the size marked "everything else".
- **Several texts need labels.** Unlabelled bodies/titles, or a text labelled
  for one rule only, fail with code 100, subcode 1885878. Each rule names its
  own `body_label`/`title_label`, and every text carries all of them so every
  placement rotates every text.
- Results per size: ad insights with `breakdowns=media_asset` return a row per
  image/video (also for multi-media items and stack members);
  `body_asset`/`title_asset` give per-text results.
- After creating, the route reads back `asset_feed_spec` and warns ("Published
  — check") if sizes or rules are missing or read-back fails.
- The publish rename names each size by shape: `AdName_9x16`, `AdName_4x5`.

## Errors

- Token problems are Graph error codes **190 / 102** (`MetaGraphError`) —
  detect by code, not message text.
- Rate limits are codes **4, 17, 32, 613, 80000–80014** (`isMetaRateLimit`).
- The wizard turns common errors into plain language (`classifyPublishError` in
  `src/components/PublishWizard/index.tsx`); the raw envelope (`fbtrace_id`,
  `error_subcode`, `error_user_msg`, the payload) is in your hosting logs.
- "Required Field Is Missing (link)" → no destination URL on the row.

## Probing Meta yourself

`scripts/probe-multi-media.mts` runs the app's own payload builder against the
live API (Node 22.6+):

```bash
node --experimental-strip-types --no-warnings scripts/probe-multi-media.mts <command> --from-firestore <your name>
```

- `campaigns` / `read <campaign id or name>` — read-only.
- `validate` / `matrix <campaign or ad set id> <page id> <link>` —
  `validate_only`: Meta checks the payload and **creates nothing**.
- `singles <campaign or ad set id>` — `validate_only` for Single Image /
  Single Video with 2–3 sizes, including several texts and enhancements.
- `create …` — creates **one real PAUSED ad** named `*-DELETE-ME` and reads it
  back. Delete it in Ads Manager afterwards.

The token comes from `META_TOKEN`, or `--from-firestore` reads your stored
token with your `gcloud` login (it is never printed). Tips: with curl, pass
`-g` or `--data-urlencode` for nested `fields={…}`, or the nested fields
silently vanish; `?metadata=1` introspection is disabled on ad nodes.
