/**
 * Offline checks for Meta ad-creative payload builders and publish-wizard helpers:
 * Carousel card/headline alignment, 1-size Single Image/Video + mismatch guard,
 * Multi-Media & Sized-Single ad payloads, Advantage+ degrees_of_freedom_spec,
 * runPool concurrency/stop semantics, and error classification.
 * Run: node --experimental-strip-types --no-warnings scripts/test-ad-creatives.mts
 */
import assert from 'node:assert/strict';
import {
    buildAdFromCreativeIdPayload,
    buildCarouselCreativePayload,
    buildCreativeFeatures,
    buildMultiMediaAdPayload,
    buildSingleCreativePayload,
    buildSizedSingleAdPayload,
    CREATIVE_CAROUSEL_MAX_CARDS,
    PUBLISH_STATUS,
} from '../src/lib/meta/adCreatives.ts';
import {
    classifyPublishError,
    computeAssetFileName,
    deriveAdSetDefaults,
    getPublishSlotText,
    rawPublishError,
    runPool,
} from '../src/lib/meta/publishHelpers.ts';
import { CAROUSEL_MAX_CARDS } from '../src/types/ad-types.ts';
import { buildMediaSourcingSpec, buildPlacementSpec } from '../src/lib/meta/multiMedia.ts';
import { isMetaRateLimit, looksRateLimited, RATE_LIMIT_ADVICE } from '../src/lib/meta/rateLimit.ts';

// Constant parity
assert.equal(CREATIVE_CAROUSEL_MAX_CARDS, CAROUSEL_MAX_CARDS);
assert.equal(PUBLISH_STATUS, 'PAUSED');

// ─── Advantage+ creative features ───────────────────────────────
const featsNoVideo = buildCreativeFeatures({ enhance_cta: true, video_auto_crop: true, image_animation: false }, false);
assert.deepEqual(featsNoVideo, { enhance_cta: { enroll_status: 'OPT_IN' } });

const featsWithVideo = buildCreativeFeatures({ enhance_cta: true, video_auto_crop: true }, true);
assert.deepEqual(featsWithVideo, {
    enhance_cta: { enroll_status: 'OPT_IN' },
    video_auto_crop: { enroll_status: 'OPT_IN' },
});

// ─── Carousel creative payload ──────────────────────────────────
const carousel = buildCarouselCreativePayload({
    adName: 'Spring_Carousel',
    pageId: '111',
    instagramActorId: '222',
    destinationUrl: 'https://example.com/shop',
    callToAction: 'SHOP_NOW',
    urlParameters: 'utm_source=meta',
    enhancements: { enhance_cta: true, video_auto_crop: true },
    primaryTexts: ['Primary 1', 'Ignored Primary 2'],
    headlines: ['Card 1 Head', '', 'Card 3 Head'],
    cards: [
        { type: 'image', hash: 'h1' },
        { type: 'video', videoId: 'v2' },
        { type: 'image', hash: 'h3' },
    ],
    cardThumbnails: [null, 'https://thumb.example/v2.jpg', null],
});
const carouselStory = JSON.parse(carousel.object_story_spec);
assert.equal(carouselStory.page_id, '111');
assert.equal(carouselStory.instagram_user_id, '222');
assert.equal(carouselStory.link_data.message, 'Primary 1');
assert.equal(carouselStory.link_data.multi_share_end_card, false);
assert.equal(carouselStory.link_data.child_attachments.length, 3);
assert.equal(carouselStory.link_data.child_attachments[0].name, 'Card 1 Head');
assert.equal(carouselStory.link_data.child_attachments[0].image_hash, 'h1');
// Card 2 has blank headline — never borrows Card 1 or Card 3's headline
assert.equal('name' in carouselStory.link_data.child_attachments[1], false);
assert.equal(carouselStory.link_data.child_attachments[1].video_id, 'v2');
assert.equal(carouselStory.link_data.child_attachments[1].picture, 'https://thumb.example/v2.jpg');
assert.equal('image_url' in carouselStory.link_data.child_attachments[1], false);
assert.equal(carouselStory.link_data.child_attachments[2].name, 'Card 3 Head');
assert.equal(carousel.url_tags, 'utm_source=meta');
assert.ok(JSON.parse(carousel.degrees_of_freedom_spec).creative_features_spec.video_auto_crop);

// ─── 1-size Single Image / Single Video ─────────────────────────
const singleImg = buildSingleCreativePayload({
    adType: 'single_image',
    adName: 'Hero_Img',
    pageId: '111',
    instagramActorId: '',
    destinationUrl: 'https://example.com',
    callToAction: 'LEARN_MORE',
    urlParameters: '',
    enhancements: { video_auto_crop: true, image_touchups: true },
    primaryTexts: ['Body 1', 'Body 2'],
    headlines: ['Head 1'],
    firstImageHash: 'h1',
});
assert.equal(singleImg.ok, true);
if (singleImg.ok) {
    const story = JSON.parse(singleImg.creativePayload.object_story_spec);
    const feed = JSON.parse(singleImg.creativePayload.asset_feed_spec);
    assert.equal(story.link_data.image_hash, 'h1');
    assert.equal(feed.optimization_type, 'DEGREES_OF_FREEDOM');
    assert.equal(feed.bodies.length, 2);
    assert.equal(feed.titles.length, 1);
    const dof = JSON.parse(singleImg.creativePayload.degrees_of_freedom_spec).creative_features_spec;
    assert.equal(dof.video_auto_crop, undefined);
    assert.deepEqual(dof.image_touchups, { enroll_status: 'OPT_IN' });
}

// Type mismatch: single_video given only an image hash must fail (never fall through to link_data)
const mismatchedVideo = buildSingleCreativePayload({
    adType: 'single_video',
    adName: 'Bad_Video',
    pageId: '111',
    instagramActorId: '',
    destinationUrl: 'https://example.com',
    callToAction: 'LEARN_MORE',
    urlParameters: '',
    enhancements: {},
    primaryTexts: ['Body'],
    headlines: ['Head'],
    firstImageHash: 'h1',
});
assert.equal(mismatchedVideo.ok, false);

// Missing video thumbnail must fail cleanly
const noThumbVideo = buildSingleCreativePayload({
    adType: 'single_video',
    adName: 'NoThumb',
    pageId: '111',
    instagramActorId: '',
    destinationUrl: 'https://example.com',
    callToAction: 'LEARN_MORE',
    urlParameters: '',
    enhancements: {},
    primaryTexts: ['Body'],
    headlines: ['Head'],
    firstVideoId: '999',
    videoThumbnailUrl: null,
});
assert.equal(noThumbVideo.ok, false);

// Two-step ad payload is always PAUSED
const adFromCreative = buildAdFromCreativeIdPayload({
    adName: 'Hero_Img',
    adSetId: 'as_1',
    creativeId: 'cr_1',
    pixelId: 'px_1',
});
assert.equal(adFromCreative.status, 'PAUSED');
assert.equal(JSON.parse(adFromCreative.creative).creative_id, 'cr_1');
assert.equal(JSON.parse(adFromCreative.tracking_specs)[0].fb_pixel[0], 'px_1');

// ─── Multi-Media & Sized-Single ad payloads ─────────────────────
const mmBuilt = buildMediaSourcingSpec({
    items: [
        { type: 'image', hash: 'h1', width: 1080, height: 1080, stack: 0 },
        { type: 'video', videoId: 'v1', thumbnailUrl: 'https://thumb.example/v1.jpg' },
    ],
    primaryTexts: ['PT1'],
    headlines: ['HL1'],
});
const mmPayload = buildMultiMediaAdPayload({
    adSetId: 'as_1',
    adName: 'MM_Ad',
    pageId: '111',
    instagramActorId: '222',
    pixelId: '',
    destinationUrl: 'https://example.com',
    callToAction: 'SHOP_NOW',
    urlParameters: 'utm_campaign=test',
    enhancements: { video_auto_crop: true },
    mediaSourcingSpec: mmBuilt.spec,
    items: mmBuilt.items,
});
assert.equal(mmPayload.status, 'PAUSED');
assert.equal('tracking_specs' in mmPayload, false);
const mmCreative = JSON.parse(mmPayload.creative);
assert.equal(mmCreative.object_story_spec.link_data.image_hash, 'h1');
assert.equal(mmCreative.url_tags, 'utm_campaign=test');
assert.ok(mmCreative.degrees_of_freedom_spec.creative_features_spec.video_auto_crop);

const pacSpec = buildPlacementSpec({
    type: 'image',
    media: [
        { id: 'h_vert', placement: 'stories_reels' },
        { id: 'h_sq', placement: 'default' },
    ],
    primaryTexts: ['PT1', 'PT2'],
    headlines: ['HL1'],
    link: 'https://example.com',
    callToAction: 'SHOP_NOW',
});
const pacPayload = buildSizedSingleAdPayload({
    type: 'image',
    adSetId: 'as_1',
    adName: 'Sized_Ad',
    pageId: '111',
    instagramActorId: '',
    pixelId: 'px_1',
    urlParameters: '',
    enhancements: {},
    assetFeedSpec: pacSpec,
});
assert.equal(pacPayload.status, 'PAUSED');
assert.equal(JSON.parse(pacPayload.creative).asset_feed_spec.optimization_type, 'PLACEMENT');

// ─── Publish helpers ────────────────────────────────────────────
assert.equal(
    computeAssetFileName({ adName: 'Ad1', assetIndex: 0, totalAssets: 1, assetType: 'image', originalName: 'Photo.PNG' }),
    'Ad1.png'
);
assert.equal(
    computeAssetFileName({ adName: 'Ad1', assetIndex: 1, totalAssets: 2, assetType: 'image', originalName: 'clip.jpg', stackInfo: { index: 0, tag: '9x16' } }),
    'Ad1_1_9x16.jpg'
);
assert.equal(
    computeAssetFileName({ adName: 'Ad1', assetIndex: 0, totalAssets: 2, assetType: 'video', singleTag: '4x5' }),
    'Ad1_4x5.mp4'
);

assert.equal(getPublishSlotText(null), null);
assert.equal(getPublishSlotText({ masterItem: { text: 'Master' }, isCustomized: false }), 'Master');
assert.equal(getPublishSlotText({ masterItem: { text: 'Master' }, isCustomized: true, localText: '' }), '');

assert.match(classifyPublishError({ code: 'TOKEN_STORE_UNAVAILABLE' }), /503/);
assert.equal(classifyPublishError({ errorCode: 17 }), RATE_LIMIT_ADVICE);
assert.equal(classifyPublishError({ errorCode: '80010' }), RATE_LIMIT_ADVICE);
assert.equal(classifyPublishError({ error: 'Meta request limit' }), RATE_LIMIT_ADVICE);
// Parity between publishHelpers and rateLimit.ts
for (const code of [4, 17, 32, 613, 80000, 80007, 80010, 80014, '17', '80004']) {
    assert.equal(isMetaRateLimit(code), true, String(code));
    assert.equal(classifyPublishError({ errorCode: code }), RATE_LIMIT_ADVICE, String(code));
}
assert.equal(looksRateLimited('Meta request limit'), true);
assert.match(classifyPublishError({ errorCode: 190 }), /expired/i);
assert.match(classifyPublishError({ errorCode: 102 }), /expired/i);
assert.match(classifyPublishError({ error: 'Video failed processing on Meta' }), /Re-upload/);
assert.equal(
    rawPublishError({ error: 'Invalid parameter', details: { code: 100, error_subcode: 1885878, fbtrace_id: 'abc' } }),
    'Invalid parameter (code 100, subcode 1885878, trace abc)'
);

assert.equal(deriveAdSetDefaults('OUTCOME_SALES').needsPixel, true);
assert.equal(deriveAdSetDefaults('OUTCOME_TRAFFIC').needsPixel, false);

// runPool preserves order, bounds concurrency, and respects shouldStop
let active = 0;
let maxActive = 0;
let stop = false;
const poolOut = await runPool(
    [10, 20, 30, 40, 50],
    2,
    async (n, idx) => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise(r => setTimeout(r, 5));
        active--;
        if (idx === 1) stop = true;
        return n * 2;
    },
    () => stop
);
assert.ok(maxActive <= 2);
assert.equal(poolOut[0], 20);
assert.equal(poolOut[1], 40);
assert.equal(poolOut[4], undefined);

console.log('ad creatives & publish helpers: ok');
