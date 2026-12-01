import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/server/verifyAuth';
import { isMetaId } from '@/lib/server/ids';
import { requireMetaToken } from '@/lib/server/metaAuth';
import { safeHttpUrl } from '@/lib/url';
import { logger, serializeError, serializeMetaError } from '@/lib/logger';
import crypto from 'crypto';

import { GRAPH_API_BASE } from '@/lib/meta/constants';
import { MetaGraphError } from '@/lib/meta/client';
import { waitForVideoReady, VIDEO_WAIT_SECONDS } from '@/lib/server/metaVideo';
import { CAROUSEL_MIN_CARDS, CAROUSEL_MAX_CARDS } from '@/types/ad-types';
import {
    buildMediaSourcingSpec,
    buildPlacementSpec,
    mediaKey,
    mediaLabel,
    normalizeMediaItems,
    singleAdSizes,
    type MultiMediaItem,
    type SingleSize,
} from '@/lib/meta/multiMedia';

// Advantage+ creative enhancement toggles supported by degrees_of_freedom_spec
/** Every type the app publishes. Flexible (creative_asset_groups_spec) was retired in Nov 2026. */
const PUBLISHABLE_AD_TYPES: unknown[] = ['multi_media', 'carousel', 'single_image', 'single_video'];

const ENHANCEMENT_KEYS = [
    'enhance_cta',
    'adapt_to_placement',
    'product_extensions',
    'video_auto_crop',
    'show_summary',
    'inline_comment',
    'image_brightness_and_contrast',
    'reveal_details_over_time',
    'site_extensions',
    'text_optimizations',
    'image_animation',
    'add_text_overlay',
    'image_templates',
    'image_touchups',
] as const;

function buildCreativeFeatures(
    enhancements: Record<string, boolean> | null | undefined,
    hasVideo: boolean
): Record<string, { enroll_status: string }> {
    const features: Record<string, { enroll_status: string }> = {};
    if (!enhancements || typeof enhancements !== 'object') return features;
    for (const key of ENHANCEMENT_KEYS) {
        if (!enhancements[key]) continue;
        if (key === 'video_auto_crop' && !hasVideo) continue;
        features[key] = { enroll_status: 'OPT_IN' };
    }
    return features;
}

// Ordered carousel card sent by the wizard — preserves the row's asset order
// so cards pair with headlines by position
interface CarouselCard {
    type: 'image' | 'video';
    hash?: string;
    videoId?: string;
}

// Video-readiness polling can wait up to VIDEO_WAIT_MS before the two Meta
// creation calls even start — give the function room beyond the plan default.
// (Vercel: values above 60s require a Pro plan; lower if deploying on Hobby.)
export const maxDuration = 300;

/** Never taken from the request. */
const PUBLISH_STATUS = 'PAUSED';

/** Meta's error envelope as the wizard reads it (classifyPublishError). */
function metaErrorResponse(data: { error?: { message?: string; type?: string; code?: number; error_subcode?: number } }, status: number, fallback: string) {
    return NextResponse.json(
        {
            error: data.error?.message || fallback,
            errorType: data.error?.type,
            errorCode: data.error?.code,
            details: data.error,
            fullResponse: data,
        },
        { status: status || 500 }
    );
}

/**
 * The two-step types (carousel, single image/video): create the AdCreative,
 * then the ad that uses it, PAUSED. Multi-media sends its creative inline instead.
 */
async function createCreativeThenAd(opts: {
    accessToken: string;
    adAccountId: string;
    adSetId: string;
    adName: string;
    pixelId: string;
    creativePayload: Record<string, string>;
    label: string;
    sid: string;
}): Promise<NextResponse> {
    const { accessToken, adAccountId, adSetId, adName, pixelId, creativePayload, label, sid } = opts;
    const post = (edge: string, payload: Record<string, string>) => fetch(`${GRAPH_API_BASE}/${adAccountId}/${edge}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Bearer ${accessToken}` },
        body: new URLSearchParams(payload),
        signal: AbortSignal.timeout(45_000),
    });

    const creativeResponse = await post('adcreatives', creativePayload);
    const creativeData = await creativeResponse.json().catch(() => ({}));
    if (!creativeResponse.ok || creativeData.error) {
        logger.error('publish', `AdCreative creation failed (${label})`, { sid, metaError: serializeMetaError(creativeData), payload: creativePayload });
        return metaErrorResponse(creativeData, creativeResponse.status, `Failed to create ${label} ad creative (${creativeResponse.status})`);
    }
    const creativeId = creativeData.id;
    logger.info('publish', `AdCreative created (${label})`, { sid, creativeId });

    const adPayload: Record<string, string> = {
        name: adName,
        adset_id: adSetId,
        status: PUBLISH_STATUS,
        creative: JSON.stringify({ creative_id: creativeId }),
        ...(pixelId ? { tracking_specs: JSON.stringify([{ 'action.type': ['offsite_conversion'], fb_pixel: [pixelId] }]) } : {}),
    };
    const adResponse = await post('ads', adPayload);
    const adData = await adResponse.json().catch(() => ({}));
    if (!adResponse.ok || adData.error) {
        logger.error('publish', `Ad creation error (${label})`, { sid, metaError: serializeMetaError(adData), payload: adPayload });
        return metaErrorResponse(adData, adResponse.status, `Failed to create ${label} ad (${adResponse.status})`);
    }

    logger.info('publish', `Ad created (${label})`, { sid, adId: adData.id, creativeId, adName });
    return NextResponse.json({ success: true, adId: adData.id, creativeId, adName });
}

/**
 * Single Image / Single Video with 2–3 sizes: placement asset customization
 * (asset_feed_spec, optimization_type PLACEMENT), sent inline like
 * multi-media. Each size gets the placements singleAdSizes assigned it
 * (9:16 → Stories & Reels, 4:5 → Feed, …) and one size covers the rest.
 */
async function publishSized(opts: {
    type: 'image' | 'video';
    accessToken: string;
    adAccountId: string;
    adSetId: string;
    adName: string;
    pageId: string;
    instagramActorId: string;
    pixelId: string;
    destinationUrl: string;
    callToAction: string;
    urlParameters: string;
    enhancements: Record<string, boolean>;
    primaryTexts: string[];
    headlines: string[];
    /** singleAdSizes of the request's media, lead first */
    sizes: SingleSize<MultiMediaItem>[];
    sid: string;
}): Promise<NextResponse> {
    const { type, accessToken, adAccountId, adSetId, adName, pageId, instagramActorId, pixelId, destinationUrl, callToAction, urlParameters, enhancements, primaryTexts, headlines, sizes, sid } = opts;
    const items = sizes.map(s => s.asset);
    const isVideo = type === 'video';
    const idOf = (item: MultiMediaItem) => (isVideo ? item.videoId : item.hash)!;

    // Videos must finish processing, and each needs a thumbnail
    const thumbs: (string | null)[] = items.map(() => null);
    if (isVideo) {
        const checks = await Promise.all(items.map(v => waitForVideoReady(accessToken, v.videoId!, sid)));
        const failed = checks.findIndex(r => r.status !== 'ready');
        if (failed >= 0) {
            const label = mediaLabel(items[failed], failed);
            return NextResponse.json(
                {
                    error: checks[failed].status === 'error'
                        ? `Video ${label} failed processing on Meta. Please re-upload it.`
                        : `Video ${label} is still processing after ${VIDEO_WAIT_SECONDS}s. Please try again in a minute.`,
                    sid,
                },
                { status: 422 }
            );
        }
        const noThumb = checks.findIndex(r => !r.thumbnailUrl);
        if (noThumb >= 0) {
            return NextResponse.json(
                { error: `Video ${mediaLabel(items[noThumb], noThumb)} has no thumbnail on Meta yet. Try again in a minute.`, sid },
                { status: 422 }
            );
        }
        checks.forEach((c, i) => { thumbs[i] = c.thumbnailUrl; });
    }

    const assetFeedSpec = buildPlacementSpec({
        type,
        media: sizes.map((size, i) => ({
            id: idOf(size.asset),
            ...(isVideo && { thumbnailUrl: thumbs[i]! }),
            placement: size.placement,
        })),
        primaryTexts,
        headlines,
        link: destinationUrl,
        callToAction,
    });

    const storyBase = {
        page_id: pageId,
        ...(instagramActorId && { instagram_user_id: instagramActorId }),
    };
    const extras: Record<string, unknown> = {};
    const creativeFeatures = buildCreativeFeatures(enhancements, isVideo);
    if (Object.keys(creativeFeatures).length > 0) {
        extras.degrees_of_freedom_spec = { creative_features_spec: creativeFeatures };
    }
    if (urlParameters) extras.url_tags = urlParameters;

    const adPayloadFor = (creative: Record<string, unknown>): Record<string, string> => ({
        name: adName,
        adset_id: adSetId,
        status: PUBLISH_STATUS,
        creative: JSON.stringify({ name: `${adName} - Creative`, ...creative, ...extras }),
        ...(pixelId ? { tracking_specs: JSON.stringify([{ 'action.type': ['offsite_conversion'], fb_pixel: [pixelId] }]) } : {}),
    });
    const postAd = (payload: Record<string, string>) => fetch(`${GRAPH_API_BASE}/${adAccountId}/ads`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Bearer ${accessToken}` },
        body: new URLSearchParams(payload),
        signal: AbortSignal.timeout(45_000),
    });

    const adPayload = adPayloadFor({ object_story_spec: storyBase, asset_feed_spec: assetFeedSpec });
    logger.info('publish', `Creating ad via placement rules (single ${type}, sizes)`, {
        sid,
        sizes: sizes.map(s => `${s.variant}→${s.placement}`),
        bodiesCount: primaryTexts.length,
        titlesCount: headlines.length,
        instagramActorId: instagramActorId || '(none)',
    });
    const adResponse = await postAd(adPayload);
    const adData = await adResponse.json().catch(() => ({}));

    if (!adResponse.ok || adData.error) {
        logger.error('publish', `Ad creation error (single ${type}, placement rules)`, { sid, metaError: serializeMetaError(adData), payload: adPayload });
        return metaErrorResponse(adData, adResponse.status, `Failed to create the ${type} ad (${adResponse.status})`);
    }

    // Read back the stored media and rules; a shortfall becomes a warning
    // (the ad exists either way)
    const warnings: string[] = [];
    try {
        const readRes = await fetch(
            `${GRAPH_API_BASE}/${adData.id}?fields=${encodeURIComponent('creative{id,asset_feed_spec}')}`,
            { headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(20_000) }
        );
        const readData = await readRes.json().catch(() => null);
        if (!readRes.ok || !readData || readData.error) {
            warnings.push('Could not verify placement setup — check this ad in Ads Manager.');
            logger.warn('publish', `Single ${type} sizes read-back returned error`, { sid, adId: adData.id, status: readRes.status, error: readData?.error });
        } else {
            const stored = readData.creative?.asset_feed_spec;
            const storedIds = new Set(((isVideo ? stored?.videos : stored?.images) ?? [])
                .map((m: { video_id?: string; hash?: string }) => (isVideo ? m.video_id : m.hash)));
            const missing = sizes.filter(s => !storedIds.has(idOf(s.asset))).map((s, i) => mediaLabel(s.asset, i));
            const rulesSent = (assetFeedSpec.asset_customization_rules as unknown[]).length;
            const rulesStored = (stored?.asset_customization_rules ?? []).length;
            if (!stored) {
                warnings.push('Meta returned no placement setup for this ad — check it in Ads Manager.');
            } else {
                if (missing.length > 0) warnings.push(`Meta didn't keep ${missing.join(', ')} — check this ad in Ads Manager.`);
                if (rulesStored < rulesSent) warnings.push(`Meta kept ${rulesStored} of ${rulesSent} placement rules — check which size shows where in Ads Manager.`);
            }
            logger[warnings.length > 0 ? 'warn' : 'info']('publish', `Single ${type} sizes read-back`, {
                sid, adId: adData.id, creativeId: readData.creative?.id,
                sizesSent: sizes.length, sizesStored: storedIds.size, rulesSent, rulesStored,
                bodiesStored: stored?.bodies?.length, titlesStored: stored?.titles?.length,
            });
        }
    } catch (e) {
        warnings.push('Could not verify placement setup — check this ad in Ads Manager.');
        logger.warn('publish', `Single ${type} sizes read-back failed (ad was created)`, { sid, adId: adData.id, error: serializeError(e) });
    }

    logger.info('publish', `Ad created (single ${type}, sizes)`, { sid, adId: adData.id, adName });
    return NextResponse.json({
        success: true,
        adId: adData.id,
        adName,
        ...(warnings.length > 0 && { warning: warnings.join(' ') }),
    });
}

/**
 * Publish an ad to an existing campaign/ad set
 * 
 * This endpoint handles the full ad creation flow:
 * 1. Upload assets (images/videos) if not already uploaded
 * 2. Create an ad creative (supports Dynamic Creative with multiple assets)
 * 3. Create the ad under the specified ad set
 * 
 * POST body (Meta token is read server-side via requireMetaToken): {
 *   adAccountId: string,       // Format: act_XXXXXXXXX
 *   adSetId: string,           // Target ad set ID
 *   pageId: string,            // Facebook Page ID for the ad
 *   adName: string,            // Name for the ad
 *   destinationUrl: string,    // Link URL
 *   callToAction: string,      // CTA type (LEARN_MORE, SHOP_NOW, etc.)
 *   primaryTexts: string[],    // Up to 5 primary texts (carousel uses only [0])
 *   headlines: string[],       // Up to 5 headlines; carousel: positional per card, up to 10
 *   imageHashes?: string[],    // Pre-uploaded image hashes
 *   videoIds?: string[],       // Pre-uploaded video IDs
 *   urlParameters?: string,    // UTM tracking params
 *   (status is always PAUSED — set here, never taken from the request)
 * }
 */
export async function POST(request: NextRequest) {
    const authed = await requireAuth(request);
    if (authed instanceof NextResponse) return authed;

    try {
        const accessToken = await requireMetaToken(authed.uid);
        if (accessToken instanceof NextResponse) return accessToken;

        const body = await request.json().catch(() => null);
        if (!body || typeof body !== 'object') {
            return NextResponse.json({ error: 'Invalid JSON request body' }, { status: 400 });
        }
        const {
            adAccountId,
            adSetId,
            pageId,
            adName,
            destinationUrl: rawDestinationUrl,
            callToAction = 'LEARN_MORE',
            primaryTexts = [],
            headlines = [],
            imageHashes = [],
            videoIds = [],
            urlParameters: rawUrlParameters = '',
            adType, // 'multi_media' | 'carousel' | 'single_image' | 'single_video'
            cards = [], // Ordered carousel cards: [{ type, hash?, videoId? }] — pairs with headlines by index
            media = [], // Ordered multi-media items: [{ type, name?, hash?, videoId?, width?, height?, stack? }] — [0] is primary
            pixelId = '', // Pixel ID for conversion tracking
            enhancements = {}, // Creative enhancement toggles
            instagramActorId = '', // Instagram Business Account ID
        } = body;

        // Strip any accidental leading `?` from url_tags (Meta prepends `?` itself).
        const urlParameters = typeof rawUrlParameters === 'string'
            ? rawUrlParameters.trim().replace(/^\?+/, '')
            : '';

        // Every ad is created PAUSED, whatever the request says: a person turns
        // ads on in Ads Manager (docs/OPERATIONS.md → Decisions already made).
        const status = PUBLISH_STATUS;

        // Validate required fields
        if (!adAccountId || !adSetId || !pageId) {
            return NextResponse.json(
                { error: 'adAccountId, adSetId, and pageId are required' },
                { status: 400 }
            );
        }

        // Ids that go into Graph URL paths (and core Meta ids) must look like Meta ids.
        const mediaVideoIds = [...(Array.isArray(cards) ? cards : []), ...(Array.isArray(media) ? media : [])]
            .map((item: { videoId?: unknown }) => item?.videoId)
            .filter(id => id !== undefined && id !== null && id !== '');
        if (
            !isMetaId(adAccountId) || !isMetaId(adSetId) || !isMetaId(pageId)
            || (pixelId && !isMetaId(pixelId))
            || (instagramActorId && !isMetaId(instagramActorId))
            || !Array.isArray(videoIds) || ![...videoIds, ...mediaVideoIds].every(isMetaId)
        ) {
            return NextResponse.json(
                { error: 'adAccountId, adSetId, pageId, pixelId, instagramActorId or a video id is not a valid Meta id' },
                { status: 400 }
            );
        }

        const destinationUrl = safeHttpUrl(typeof rawDestinationUrl === 'string' ? rawDestinationUrl : '');
        if (typeof adName !== 'string' || !adName.trim() || !destinationUrl) {
            return NextResponse.json(
                { error: 'adName and a valid http(s) destinationUrl are required' },
                { status: 400 }
            );
        }

        if (!PUBLISHABLE_AD_TYPES.includes(adType)) {
            return NextResponse.json(
                {
                    error: adType === 'flexible'
                        ? 'Flexible ads were retired. Switch the ad to Multi-Media in Build and publish again.'
                        : 'The ad needs a type: Multi-Media, Carousel, Single Image or Single Video',
                },
                { status: 400 }
            );
        }

        if (
            !Array.isArray(primaryTexts) || !Array.isArray(headlines) || !Array.isArray(imageHashes)
            || !primaryTexts.some(t => typeof t === 'string' && t.trim())
            || !headlines.some(t => typeof t === 'string' && t.trim())
        ) {
            return NextResponse.json(
                { error: 'At least one non-empty primary text and one non-empty headline are required' },
                { status: 400 }
            );
        }

        if (adType === 'carousel') {
            if (!Array.isArray(cards) || cards.length < CAROUSEL_MIN_CARDS) {
                return NextResponse.json(
                    { error: `Carousel ads require at least ${CAROUSEL_MIN_CARDS} cards, in order` },
                    { status: 400 }
                );
            }
            const invalidCard = (cards as CarouselCard[]).slice(0, CAROUSEL_MAX_CARDS).some(
                c => !c || (c.type === 'video' ? !c.videoId : c.type === 'image' ? !c.hash : true)
            );
            if (invalidCard) {
                return NextResponse.json(
                    { error: 'Every carousel card must include a valid image hash or video id' },
                    { status: 400 }
                );
            }
        } else if (adType === 'multi_media') {
            if (!Array.isArray(media) || media.length === 0) {
                return NextResponse.json(
                    { error: 'Multi-media ads require at least one media item, in order' },
                    { status: 400 }
                );
            }
        } else if (imageHashes.length === 0 && videoIds.length === 0) {
            return NextResponse.json(
                { error: 'At least one image hash or video ID is required' },
                { status: 400 }
            );
        }

        // Generate a unique session ID to correlate all logs from this publish attempt
        const sid = crypto.randomBytes(4).toString('hex');

        // A single ad with 2–3 sizes (one per shape, same rule as the row):
        // each size goes to its placements through placement asset customization
        const isSingleAd = adType === 'single_image' || adType === 'single_video';
        const singleSizes = isSingleAd
            ? singleAdSizes(normalizeMediaItems(media).items.map(item => ({
                ...item,
                name: item.name ?? '',
                dimensions: item.width && item.height ? { width: item.width, height: item.height } : undefined,
            }))).sizes
            : [];
        const sized = singleSizes.length > 1 ? singleSizes : null;
        const leadType = sized?.[0].asset.type;
        if (sized && leadType !== (adType === 'single_video' ? 'video' : 'image')) {
            return NextResponse.json(
                { error: `This ${adType} ad leads with a ${leadType} — check that the asset type matches the ad type.`, sid },
                { status: 422 }
            );
        }

        logger.info('publish', 'Ad publish request', {
            sid, adAccountId, adSetId, pageId, adName, destinationUrl, callToAction,
            primaryTextsCount: primaryTexts.length, headlinesCount: headlines.length,
            imageHashesCount: imageHashes.length,
            videoIdsCount: videoIds.length, urlParameters, status,
        });

        // UTM parameters are NOT appended to destinationUrl — each creative
        // carries them in `url_tags` (see docs/META_API.md).
        logger.debug('publish', 'Ad info', { sid, adType, urlParameters });

        // Verify the lead video for a 1-size single_video ad has finished
        // processing and capture its full-size thumbnail. Let MetaGraphError
        // propagate to the outer catch so rate limits (code 17) and expired
        // tokens (190/102) are never swallowed or misclassified.
        // (Sized singles, carousel, and multi-media handle their own polling below.)
        let videoThumbnailUrl: string | null = null;
        const firstVideoId = videoIds[0];
        const firstImageHash = imageHashes[0];

        if (adType === 'single_video' && !sized && firstVideoId) {
            logger.info('publish', 'Polling video processing status', { sid, videoId: firstVideoId });
            const result = await waitForVideoReady(accessToken, firstVideoId as string, sid);

            if (result.status === 'error') {
                return NextResponse.json(
                    { error: 'Video failed processing on Meta. Please re-upload it.', sid },
                    { status: 422 }
                );
            }
            if (result.status === 'timeout') {
                logger.error('publish', 'Video still processing after the wait', { sid, videoId: firstVideoId, waitedSeconds: VIDEO_WAIT_SECONDS });
                return NextResponse.json(
                    { error: `Video is still processing after ${VIDEO_WAIT_SECONDS}s. Please try again in a minute.`, sid },
                    { status: 422 }
                );
            }

            videoThumbnailUrl = result.thumbnailUrl;
            logger.info('publish', 'Video ready for ad use', { sid, videoId: firstVideoId, thumbnailUrl: videoThumbnailUrl });
        }

        // === ROUTE BY AD TYPE ===
        // multi_media → inline creative with media_sourcing_spec (direct ad creation)
        // carousel → object_story_spec.link_data.child_attachments (two-step)
        // single_image / single_video → asset_feed_spec + AdCreative (two-step)
        // single_image / single_video with sizes → asset_feed_spec placement rules
        // (Flexible's creative_asset_groups_spec was retired in Nov 2026.)

        if (isSingleAd && sized) {
            return publishSized({
                type: adType === 'single_video' ? 'video' : 'image',
                accessToken, adAccountId, adSetId, adName, pageId, instagramActorId, pixelId,
                destinationUrl, callToAction, urlParameters, enhancements,
                primaryTexts: primaryTexts as string[], headlines: headlines as string[],
                sizes: sized, sid,
            });
        }

        if (adType === 'multi_media') {
            // === MULTI-MEDIA: creative.media_sourcing_spec (docs/META_API.md) ===
            // One ad, up to 10 images + videos. Item 0 is the primary media in
            // object_story_spec and is ALSO listed in the spec (Meta requires
            // both). Images sharing a `stack` become one group of orientation
            // variants (Meta serves the variant that fits each placement).
            const { items, droppedDuplicates, droppedInvalid } = normalizeMediaItems(media);
            if (items.length === 0) {
                return NextResponse.json(
                    { error: 'Multi-media ad has no usable media (every item was missing its image hash or video id).', sid },
                    { status: 422 }
                );
            }
            if (droppedInvalid > 0) {
                logger.warn('publish', 'Dropped malformed multi-media items', { sid, droppedInvalid });
            }

            // Every video must finish processing, and each spec entry needs
            // a thumbnail_url. Parallel polls → one polling window total.
            const videoChecks = await Promise.all(
                items.map(item =>
                    item.type === 'video' && item.videoId
                        ? waitForVideoReady(accessToken, item.videoId, sid)
                        : Promise.resolve(null)
                )
            );
            const failedIndex = videoChecks.findIndex(r => r && r.status !== 'ready');
            if (failedIndex >= 0) {
                const failed = videoChecks[failedIndex]!;
                const label = mediaLabel(items[failedIndex], failedIndex);
                return NextResponse.json(
                    {
                        error: failed.status === 'error'
                            ? `Video ${label} failed processing on Meta. Please re-upload it.`
                            : `Video ${label} is still processing after ${VIDEO_WAIT_SECONDS}s. Please try again in a minute.`,
                        sid,
                    },
                    { status: 422 }
                );
            }
            const missingThumbIndex = videoChecks.findIndex(r => r && !r.thumbnailUrl);
            if (missingThumbIndex >= 0) {
                return NextResponse.json(
                    { error: `Video ${mediaLabel(items[missingThumbIndex], missingThumbIndex)} has no thumbnail on Meta yet — multi-media ads need one per video. Try again in a minute.`, sid },
                    { status: 422 }
                );
            }
            const withThumbs = items.map((item, i) => ({
                ...item,
                thumbnailUrl: videoChecks[i]?.thumbnailUrl ?? null,
            }));

            const built = buildMediaSourcingSpec({
                items: withThumbs,
                primaryTexts: primaryTexts as string[],
                headlines: headlines as string[],
            });
            const primary = built.items[0];

            const callToActionSpec = {
                type: callToAction,
                value: { link: destinationUrl },
            };
            const objectStorySpec: Record<string, unknown> = {
                page_id: pageId,
                ...(instagramActorId && { instagram_user_id: instagramActorId }),
            };
            if (primary.type === 'video') {
                objectStorySpec.video_data = {
                    video_id: primary.videoId,
                    image_url: primary.thumbnailUrl,
                    call_to_action: callToActionSpec,
                };
            } else {
                objectStorySpec.link_data = {
                    link: destinationUrl,
                    image_hash: primary.hash,
                    call_to_action: callToActionSpec,
                };
            }

            const creativeObject: Record<string, unknown> = {
                name: `${adName} - Creative`,
                object_story_spec: objectStorySpec,
                media_sourcing_spec: built.spec,
                ...(instagramActorId && { instagram_user_id: instagramActorId }),
            };

            const creativeFeatures = buildCreativeFeatures(
                enhancements,
                built.items.some(item => item.type === 'video')
            );
            if (Object.keys(creativeFeatures).length > 0) {
                creativeObject.degrees_of_freedom_spec = {
                    creative_features_spec: creativeFeatures,
                };
            }
            if (urlParameters) {
                creativeObject.url_tags = urlParameters;
            }

            const adPayload: Record<string, string> = {
                name: adName,
                adset_id: adSetId,
                status: status,
                creative: JSON.stringify(creativeObject),
                ...(pixelId ? { tracking_specs: JSON.stringify([{ 'action.type': ['offsite_conversion'], fb_pixel: [pixelId] }]) } : {}),
            };

            logger.info('publish', 'Creating ad via media_sourcing_spec (multi-media)', {
                sid,
                mediaCount: built.items.length,
                imageCount: built.items.filter(i => i.type === 'image').length,
                videoCount: built.items.filter(i => i.type === 'video').length,
                droppedDuplicates,
                groupCount: built.groupCount,
                primaryType: primary.type,
                instagramActorId: instagramActorId || '(none)',
            });

            const adResponse = await fetch(
                `${GRAPH_API_BASE}/${adAccountId}/ads`,
                {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/x-www-form-urlencoded',
                        Authorization: `Bearer ${accessToken}`,
                    },
                    body: new URLSearchParams(adPayload),
                    signal: AbortSignal.timeout(45_000),
                }
            );
            const adData = await adResponse.json().catch(() => ({}));

            if (!adResponse.ok || adData.error) {
                logger.error('publish', 'Ad creation error (multi-media path)', { sid, metaError: serializeMetaError(adData), payload: adPayload });
                return metaErrorResponse(adData, adResponse.status, `Failed to create multi-media ad (${adResponse.status})`);
            }

            // Read back what Meta actually stored and compare item-by-item.
            let mediaPersisted: number | null = null;
            const warnings: string[] = [];
            if (droppedDuplicates > 0) {
                warnings.push(`${droppedDuplicates} file(s) were identical to another in this ad and were sent once.`);
            }
            try {
                const readRes = await fetch(
                    `${GRAPH_API_BASE}/${adData.id}?fields=${encodeURIComponent('creative{id,media_sourcing_spec}')}`,
                    { headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(20_000) }
                );
                const readData = await readRes.json().catch(() => null);
                const stored = readRes.ok && !readData?.error ? readData?.creative?.media_sourcing_spec : null;
                if (stored) {
                    type StoredMedia = { source?: string; hash?: string; video_id?: string; original_video_id?: string; group_id?: string };
                    const ours = [
                        ...((stored.images ?? []) as StoredMedia[]).filter(m => m.source === 'multi_media')
                            .map(m => ({ key: mediaKey({ type: 'image', hash: m.hash }), group: m.group_id })),
                        ...((stored.videos ?? []) as StoredMedia[]).filter(m => m.source === 'multi_media')
                            .map(m => ({ key: mediaKey({ type: 'video', videoId: m.original_video_id ?? m.video_id }), group: undefined })),
                    ];
                    const persistedKeys = new Set(ours.map(m => m.key));
                    mediaPersisted = built.items.filter(item => persistedKeys.has(mediaKey(item))).length;
                    const missing = built.items
                        .map((item, i) => ({ item, i }))
                        .filter(({ item }) => !persistedKeys.has(mediaKey(item)))
                        .map(({ item, i }) => mediaLabel(item, i));
                    if (missing.length > 0) {
                        warnings.push(`Meta didn't keep ${missing.join(', ')} — check this ad in Ads Manager.`);
                    }
                    const groupsPersisted = new Set(ours.map(m => m.group).filter(Boolean)).size;
                    if (groupsPersisted < built.groupCount) {
                        warnings.push(`Meta kept ${groupsPersisted} of ${built.groupCount} image stacks — shapes may not be matched to placements.`);
                    }
                    logger[warnings.length > 0 ? 'warn' : 'info']('publish', 'Multi-media read-back', {
                        sid, adId: adData.id, creativeId: readData.creative?.id,
                        mediaSent: built.items.length, mediaPersisted, missing,
                        groupsSent: built.groupCount, groupsPersisted,
                        metaAddedItems: ((stored.images?.length ?? 0) + (stored.videos?.length ?? 0)) - ours.length,
                    });
                } else {
                    warnings.push('Could not verify stored multi-media items — check this ad in Ads Manager.');
                    logger.warn('publish', 'Multi-media read-back returned no media_sourcing_spec', { sid, adId: adData.id, status: readRes.status, readData });
                }
            } catch (e) {
                warnings.push('Could not verify stored multi-media items — check this ad in Ads Manager.');
                logger.warn('publish', 'Multi-media read-back failed (ad was created)', { sid, adId: adData.id, error: serializeError(e) });
            }

            logger.info('publish', 'Ad created (multi-media path)', { sid, adId: adData.id, adName });

            return NextResponse.json({
                success: true,
                adId: adData.id,
                adName,
                mediaSent: built.items.length,
                mediaPersisted,
                ...(warnings.length > 0 && { warning: warnings.join(' ') }),
            });

        } else if (adType === 'carousel') {
            // === CAROUSEL: child_attachments, paired by position ===
            // Card i = asset i + headline i. The wizard sends headlines
            // positionally ('' for a deliberately blank slot — that card's name
            // is omitted, never borrowed from another card); only an out-of-range
            // index falls back to the last headline. Primary Text 1 is the
            // single ad-level message shown above all cards.
            const carouselCards = (cards as CarouselCard[]).slice(0, CAROUSEL_MAX_CARDS);

            // All video cards must finish processing, and each needs a
            // thumbnail (Meta requires a picture on video child attachments).
            // Polls run in parallel so a many-video deck waits one polling
            // window (max VIDEO_WAIT_MS), not one per video — serial polling of up to
            // 10 videos could exceed the serverless execution ceiling.
            const videoChecks = await Promise.all(
                carouselCards.map(card =>
                    card.type === 'video' && card.videoId
                        ? waitForVideoReady(accessToken, card.videoId, sid)
                        : Promise.resolve(null)
                )
            );
            if (videoChecks.some(r => r?.status === 'error')) {
                return NextResponse.json(
                    { error: 'A carousel video failed processing on Meta. Please re-upload it.' },
                    { status: 422 }
                );
            }
            if (videoChecks.some(r => r?.status === 'timeout')) {
                return NextResponse.json(
                    { error: `A carousel video is still processing after ${VIDEO_WAIT_SECONDS}s. Please try again in a minute.` },
                    { status: 422 }
                );
            }
            // Meta requires a picture on every video card (as multi-media does)
            if (videoChecks.some(r => r && !r.thumbnailUrl)) {
                return NextResponse.json(
                    { error: 'A carousel video has no thumbnail on Meta yet. Try again in a minute.', sid },
                    { status: 422 }
                );
            }
            const cardThumbnails = videoChecks.map(r => r?.thumbnailUrl ?? null);

            const childAttachments = carouselCards.map((card, i) => {
                // Card i pairs strictly with headline i — never borrow a neighbour's headline.
                const cardHeadline = typeof headlines[i] === 'string' ? headlines[i].trim() : '';
                return {
                    link: destinationUrl,
                    ...(cardHeadline && { name: cardHeadline }),
                    ...(card.type === 'video' && card.videoId
                        // child_attachments takes `picture` (a URL) or `image_hash`,
                        // NOT `image_url` (that's a video_data field) — using image_url
                        // here silently drops the thumbnail / gets the card rejected.
                        ? { video_id: card.videoId, ...(cardThumbnails[i] && { picture: cardThumbnails[i] }) }
                        : { image_hash: card.hash }),
                    call_to_action: {
                        type: callToAction,
                        value: { link: destinationUrl },
                    },
                };
            });

            const objectStorySpec: Record<string, unknown> = {
                page_id: pageId,
                ...(instagramActorId && { instagram_user_id: instagramActorId }),
                link_data: {
                    link: destinationUrl,
                    message: primaryTexts[0] || '',
                    child_attachments: childAttachments,
                    // Don't append Meta's auto-generated end card — the deck
                    // is exactly the cards the strategist built
                    multi_share_end_card: false,
                },
            };

            const creativePayload: Record<string, string> = {
                name: `${adName} - Creative`,
                object_story_spec: JSON.stringify(objectStorySpec),
                ...(instagramActorId && { instagram_user_id: instagramActorId }),
            };

            const creativeFeatures = buildCreativeFeatures(
                enhancements,
                carouselCards.some(c => c.type === 'video')
            );
            if (Object.keys(creativeFeatures).length > 0) {
                creativePayload.degrees_of_freedom_spec = JSON.stringify({
                    creative_features_spec: creativeFeatures,
                });
            }

            if (urlParameters) {
                creativePayload.url_tags = urlParameters;
            }

            logger.info('publish', 'Creating AdCreative via child_attachments (carousel)', {
                sid,
                cardCount: carouselCards.length,
                videoCards: carouselCards.filter(c => c.type === 'video').length,
                headlinesCount: headlines.length,
                instagramActorId: instagramActorId || '(none)',
            });

            return createCreativeThenAd({ accessToken, adAccountId, adSetId, adName, pixelId, creativePayload, label: 'carousel', sid });

        } else if (isSingleAd) {
            // === SINGLE IMAGE/VIDEO: asset_feed_spec + AdCreative → Ad ===
            // Uses the production-proven pattern: object_story_spec + asset_feed_spec
            // with optimization_type: DEGREES_OF_FREEDOM and is_dynamic_creative: false.
            // Supports multiple bodies/titles (up to 5 each) with a single media asset.

            // Build asset_feed_spec with bodies, titles, and optimization_type
            const assetFeedSpec: Record<string, unknown> = {
                bodies: (primaryTexts as string[]).slice(0, 5).map((text: string) => ({ text })),
                titles: (headlines as string[]).slice(0, 5).map((text: string) => ({ text })),
                optimization_type: 'DEGREES_OF_FREEDOM',
            };

            // Build object_story_spec with lead asset
            const objectStorySpec: Record<string, unknown> = {
                page_id: pageId,
                ...(instagramActorId && { instagram_user_id: instagramActorId }),
            };

            if (adType === 'single_video' && firstVideoId && !videoThumbnailUrl) {
                return NextResponse.json(
                    { error: 'The video has no thumbnail on Meta yet. Try again in a minute.', sid },
                    { status: 422 }
                );
            }
            if (adType === 'single_video' && firstVideoId) {
                objectStorySpec.video_data = {
                    video_id: firstVideoId,
                    call_to_action: {
                        type: callToAction,
                        value: { link: destinationUrl },
                    },
                    ...(videoThumbnailUrl && { image_url: videoThumbnailUrl }),
                };
            } else if (adType === 'single_image' && firstImageHash) {
                objectStorySpec.link_data = {
                    link: destinationUrl,
                    image_hash: firstImageHash,
                    call_to_action: {
                        type: callToAction,
                        value: { link: destinationUrl },
                    },
                };
            }

            // Guard: if neither media block was set, the row's asset type doesn't
            // match the ad type (e.g. a single_image row holding only a video) —
            // fail clearly instead of sending a media-less creative Meta rejects.
            if (!objectStorySpec.video_data && !objectStorySpec.link_data) {
                return NextResponse.json(
                    { error: `This ${adType} ad has no usable ${adType === 'single_video' ? 'video' : 'image'} asset — check that the asset type matches the ad type.`, sid },
                    { status: 422 }
                );
            }

            // Build creative payload
            const creativePayload: Record<string, string> = {
                name: `${adName} - Creative`,
                object_story_spec: JSON.stringify(objectStorySpec),
                asset_feed_spec: JSON.stringify(assetFeedSpec),
                ...(instagramActorId && { instagram_user_id: instagramActorId }),
            };

            // Build degrees_of_freedom_spec for Advantage+ creative enhancements
            const creativeFeatures = buildCreativeFeatures(enhancements, adType === 'single_video');

            if (Object.keys(creativeFeatures).length > 0) {
                creativePayload.degrees_of_freedom_spec = JSON.stringify({
                    creative_features_spec: creativeFeatures,
                });
            }

            // Add url_tags for tracking
            if (urlParameters) {
                creativePayload.url_tags = urlParameters;
            }

            logger.info('publish', 'Creating AdCreative via asset_feed_spec (single ad)', {
                sid, adType,
                bodiesCount: primaryTexts.length,
                titlesCount: headlines.length,
                hasVideo: !!firstVideoId,
                hasImage: !!firstImageHash,
                instagramActorId: instagramActorId || '(none)',
            });

            return createCreativeThenAd({ accessToken, adAccountId, adSetId, adName, pixelId, creativePayload, label: adType, sid });
        }

        // Unreachable: the type was checked above
        return NextResponse.json({ error: 'Unknown ad type' }, { status: 400 });

    } catch (error) {
        // A Graph error while checking videos (a rate limit, mostly) is
        // passed on as Meta's envelope so the wizard can read its code
        if (error instanceof MetaGraphError) {
            logger.error('publish', 'Meta error while checking videos', { error: serializeError(error) });
            return metaErrorResponse(
                { error: { message: error.message, code: error.code, error_subcode: error.subcode } },
                error.code === 190 || error.code === 102 ? 401 : 400,
                'Failed to check the videos on Meta',
            );
        }
        logger.error('publish', 'Publish error', { error: serializeError(error) });
        return NextResponse.json(
            { error: 'Failed to publish ad' },
            { status: 500 }
        );
    }
}
