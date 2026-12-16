import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/server/verifyAuth';
import { isMetaId, pickMetaThumbnails } from '@/lib/server/ids';
import { requireMetaToken } from '@/lib/server/metaAuth';
import { metaErrorResponse, metaGraphRequest } from '@/lib/server/metaGraph';
import { safeHttpUrl } from '@/lib/url';
import { logger, serializeError, serializeMetaError } from '@/lib/logger';
import crypto from 'crypto';

import { MetaGraphError } from '@/lib/meta/client';
import { waitForVideoReady, VIDEO_WAIT_SECONDS, type VideoReadiness } from '@/lib/server/metaVideo';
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
import {
    buildAdFromCreativeIdPayload,
    buildCarouselCreativePayload,
    buildMultiMediaAdPayload,
    buildSingleCreativePayload,
    buildSizedSingleAdPayload,
    PUBLISH_STATUS,
    PUBLISHABLE_AD_TYPES,
    type CarouselCard,
} from '@/lib/meta/adCreatives';
import { withMetaUsage } from '@/lib/server/metaUsage';

// Video-readiness polling can wait up to VIDEO_WAIT_MS before the two Meta
// creation calls even start — give the function room beyond the plan default.
// (Vercel: values above 60s require a Pro plan; lower if deploying on Hobby.)
export const maxDuration = 300;

/**
 * The two-step types (carousel, 1-size single image/video): create the
 * AdCreative, then the ad that uses it, PAUSED. Multi-media and sized singles
 * send their creative inline instead.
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

    const creativeRes = await metaGraphRequest<{ id?: string }>(
        `/${adAccountId}/adcreatives`,
        accessToken,
        { form: creativePayload, timeoutMs: 45_000 }
    );
    if (!creativeRes.ok) {
        logger.error('publish', `AdCreative creation failed (${label})`, {
            sid,
            metaError: serializeMetaError(creativeRes.data),
            payload: creativePayload,
        });
        return metaErrorResponse(creativeRes.data, creativeRes.status, `Failed to create ${label} ad creative (${creativeRes.status})`);
    }
    const creativeId = creativeRes.data.id;
    if (!creativeId) {
        logger.error('publish', `AdCreative response missing id (${label})`, { sid, data: creativeRes.data });
        return NextResponse.json({ error: `Meta returned no creative id for ${label} ad`, sid }, { status: 502 });
    }
    logger.info('publish', `AdCreative created (${label})`, { sid, creativeId });

    const adPayload = buildAdFromCreativeIdPayload({ adName, adSetId, creativeId, pixelId });
    const adRes = await metaGraphRequest<{ id?: string }>(
        `/${adAccountId}/ads`,
        accessToken,
        { form: adPayload, timeoutMs: 45_000 }
    );
    if (!adRes.ok || !adRes.data.id) {
        logger.error('publish', `Ad creation error (${label})`, {
            sid,
            metaError: serializeMetaError(adRes.data),
            payload: adPayload,
        });
        return metaErrorResponse(adRes.data, adRes.status, `Failed to create ${label} ad (${adRes.status})`);
    }

    logger.info('publish', `Ad created (${label})`, { sid, adId: adRes.data.id, creativeId, adName });
    return NextResponse.json({ success: true, adId: adRes.data.id, creativeId, adName });
}

/**
 * Single Image / Single Video with 2–3 sizes: placement asset customization
 * (asset_feed_spec, optimization_type PLACEMENT), sent inline like multi-media.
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
    sizes: SingleSize<MultiMediaItem>[];
    sid: string;
    videoReady: (videoId: string) => Promise<VideoReadiness>;
}): Promise<NextResponse> {
    const { type, adAccountId, accessToken, adName, sizes, sid, videoReady } = opts;
    const items = sizes.map(s => s.asset);
    const isVideo = type === 'video';
    const idOf = (item: MultiMediaItem) => (isVideo ? item.videoId : item.hash)!;

    const thumbnails: (string | null)[] = items.map(() => null);
    if (isVideo) {
        const checks = await Promise.all(items.map(v => videoReady(v.videoId!)));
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
        checks.forEach((c, i) => { thumbnails[i] = c.thumbnailUrl; });
    }

    const assetFeedSpec = buildPlacementSpec({
        type,
        media: sizes.map((size, i) => ({
            id: idOf(size.asset),
            ...(isVideo && { thumbnailUrl: thumbnails[i]! }),
            placement: size.placement,
        })),
        primaryTexts: opts.primaryTexts,
        headlines: opts.headlines,
        link: opts.destinationUrl,
        callToAction: opts.callToAction,
    });
    const adPayload = buildSizedSingleAdPayload({ ...opts, assetFeedSpec });

    logger.info('publish', `Creating ad via placement rules (single ${type}, sizes)`, {
        sid,
        sizes: sizes.map(s => `${s.variant}→${s.placement}`),
        bodiesCount: opts.primaryTexts.length,
        titlesCount: opts.headlines.length,
        instagramActorId: opts.instagramActorId || '(none)',
    });

    const adRes = await metaGraphRequest<{ id?: string }>(
        `/${adAccountId}/ads`,
        accessToken,
        { form: adPayload, timeoutMs: 45_000 }
    );
    if (!adRes.ok || !adRes.data.id) {
        logger.error('publish', `Ad creation error (single ${type}, placement rules)`, {
            sid,
            metaError: serializeMetaError(adRes.data),
            payload: adPayload,
        });
        return metaErrorResponse(adRes.data, adRes.status, `Failed to create the ${type} ad (${adRes.status})`);
    }
    const adId = adRes.data.id;

    // Read back the stored media and rules; a shortfall becomes a warning
    const warnings: string[] = [];
    try {
        type ReadBack = {
            creative?: {
                id?: string;
                asset_feed_spec?: {
                    images?: { hash?: string }[];
                    videos?: { video_id?: string }[];
                    asset_customization_rules?: unknown[];
                    bodies?: unknown[];
                    titles?: unknown[];
                };
            };
        };
        const readRes = await metaGraphRequest<ReadBack>(
            `/${adId}?fields=${encodeURIComponent('creative{id,asset_feed_spec}')}`,
            accessToken,
            { timeoutMs: 20_000 }
        );
        if (!readRes.ok) {
            warnings.push('Could not verify placement setup — check this ad in Ads Manager.');
            logger.warn('publish', `Single ${type} sizes read-back returned error`, {
                sid, adId, status: readRes.status, error: readRes.data.error,
            });
        } else {
            const stored = readRes.data.creative?.asset_feed_spec;
            const storedIds = new Set(
                ((isVideo ? stored?.videos : stored?.images) ?? [])
                    .map((m: { video_id?: string; hash?: string }) => (isVideo ? m.video_id : m.hash))
            );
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
                sid, adId, creativeId: readRes.data.creative?.id,
                sizesSent: sizes.length, sizesStored: storedIds.size, rulesSent, rulesStored,
                bodiesStored: stored?.bodies?.length, titlesStored: stored?.titles?.length,
            });
        }
    } catch (e) {
        warnings.push('Could not verify placement setup — check this ad in Ads Manager.');
        logger.warn('publish', `Single ${type} sizes read-back failed (ad was created)`, { sid, adId, error: serializeError(e) });
    }

    logger.info('publish', `Ad created (single ${type}, sizes)`, { sid, adId, adName });
    return NextResponse.json({
        success: true,
        adId,
        adName,
        ...(warnings.length > 0 && { warning: warnings.join(' ') }),
    });
}

/**
 * Publish an ad (always PAUSED) to an existing campaign/ad set.
 * Supports multi_media, carousel, single_image, and single_video (1–3 sizes).
 */
export const POST = withMetaUsage(async (request: NextRequest) => {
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
            adType,
            cards = [],
            media = [],
            pixelId = '',
            enhancements = {},
            instagramActorId = '',
        } = body;

        const urlParameters = typeof rawUrlParameters === 'string'
            ? rawUrlParameters.trim().replace(/^\?+/, '')
            : '';

        if (!adAccountId || !adSetId || !pageId) {
            return NextResponse.json({ error: 'adAccountId, adSetId, and pageId are required' }, { status: 400 });
        }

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

        if (!(PUBLISHABLE_AD_TYPES as readonly unknown[]).includes(adType)) {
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

        const sid = crypto.randomBytes(4).toString('hex');

        // The wizard waits for every video once per batch and sends back the
        // thumbnails Meta gave it, so a video it confirmed costs no Graph call
        // here. Any other video is checked (and waited on) as before.
        const confirmedThumbnails = pickMetaThumbnails(body.videoThumbnails);
        const videoReady = (videoId: string): Promise<VideoReadiness> => {
            const thumbnailUrl = confirmedThumbnails.get(videoId);
            return thumbnailUrl
                ? Promise.resolve({ status: 'ready', thumbnailUrl })
                : waitForVideoReady(accessToken, videoId, sid, request.signal);
        };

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
            imageHashesCount: imageHashes.length, videoIdsCount: videoIds.length,
            urlParameters, status: PUBLISH_STATUS,
        });

        // 1. Single Image / Single Video with 2–3 sizes (placement asset customization)
        if (isSingleAd && sized) {
            return publishSized({
                type: adType === 'single_video' ? 'video' : 'image',
                accessToken, adAccountId, adSetId, adName, pageId, instagramActorId, pixelId,
                destinationUrl, callToAction, urlParameters, enhancements,
                primaryTexts: primaryTexts as string[], headlines: headlines as string[],
                sizes: sized, sid, videoReady,
            });
        }

        // 2. Multi-Media (media_sourcing_spec, inline ad creation + read-back)
        if (adType === 'multi_media') {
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

            const videoChecks = await Promise.all(
                items.map(item =>
                    item.type === 'video' && item.videoId
                        ? videoReady(item.videoId)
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
            const adPayload = buildMultiMediaAdPayload({
                adSetId, adName, pageId, instagramActorId, pixelId,
                destinationUrl, callToAction, urlParameters, enhancements,
                mediaSourcingSpec: built.spec,
                items: built.items,
            });

            logger.info('publish', 'Creating ad via media_sourcing_spec (multi-media)', {
                sid,
                mediaCount: built.items.length,
                imageCount: built.items.filter(i => i.type === 'image').length,
                videoCount: built.items.filter(i => i.type === 'video').length,
                droppedDuplicates,
                groupCount: built.groupCount,
                primaryType: built.items[0].type,
                instagramActorId: instagramActorId || '(none)',
            });

            const adRes = await metaGraphRequest<{ id?: string }>(
                `/${adAccountId}/ads`,
                accessToken,
                { form: adPayload, timeoutMs: 45_000 }
            );
            if (!adRes.ok || !adRes.data.id) {
                logger.error('publish', 'Ad creation error (multi-media path)', {
                    sid, metaError: serializeMetaError(adRes.data), payload: adPayload,
                });
                return metaErrorResponse(adRes.data, adRes.status, `Failed to create multi-media ad (${adRes.status})`);
            }
            const adId = adRes.data.id;

            // Read back what Meta actually stored and compare item-by-item.
            let mediaPersisted: number | null = null;
            const warnings: string[] = [];
            if (droppedDuplicates > 0) {
                warnings.push(`${droppedDuplicates} file(s) were identical to another in this ad and were sent once.`);
            }
            try {
                type StoredMedia = { source?: string; hash?: string; video_id?: string; original_video_id?: string; group_id?: string };
                type MultiReadBack = { creative?: { id?: string; media_sourcing_spec?: { images?: StoredMedia[]; videos?: StoredMedia[] } } };
                const readRes = await metaGraphRequest<MultiReadBack>(
                    `/${adId}?fields=${encodeURIComponent('creative{id,media_sourcing_spec}')}`,
                    accessToken,
                    { timeoutMs: 20_000 }
                );
                const stored = readRes.ok ? readRes.data.creative?.media_sourcing_spec : null;
                if (stored) {
                    const ours = [
                        ...(stored.images ?? []).filter(m => m.source === 'multi_media')
                            .map(m => ({ key: mediaKey({ type: 'image', hash: m.hash }), group: m.group_id })),
                        ...(stored.videos ?? []).filter(m => m.source === 'multi_media')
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
                        sid, adId, creativeId: readRes.data.creative?.id,
                        mediaSent: built.items.length, mediaPersisted, missing,
                        groupsSent: built.groupCount, groupsPersisted,
                        metaAddedItems: ((stored.images?.length ?? 0) + (stored.videos?.length ?? 0)) - ours.length,
                    });
                } else {
                    warnings.push('Could not verify stored multi-media items — check this ad in Ads Manager.');
                    logger.warn('publish', 'Multi-media read-back returned no media_sourcing_spec', {
                        sid, adId, status: readRes.status, readData: readRes.data,
                    });
                }
            } catch (e) {
                warnings.push('Could not verify stored multi-media items — check this ad in Ads Manager.');
                logger.warn('publish', 'Multi-media read-back failed (ad was created)', { sid, adId, error: serializeError(e) });
            }

            logger.info('publish', 'Ad created (multi-media path)', { sid, adId, adName });
            return NextResponse.json({
                success: true,
                adId,
                adName,
                mediaSent: built.items.length,
                mediaPersisted,
                ...(warnings.length > 0 && { warning: warnings.join(' ') }),
            });
        }

        // 3. Carousel (child_attachments, two-step)
        if (adType === 'carousel') {
            const carouselCards = (cards as CarouselCard[]).slice(0, CAROUSEL_MAX_CARDS);
            const videoChecks = await Promise.all(
                carouselCards.map(card =>
                    card.type === 'video' && card.videoId
                        ? videoReady(card.videoId)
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
            if (videoChecks.some(r => r && !r.thumbnailUrl)) {
                return NextResponse.json(
                    { error: 'A carousel video has no thumbnail on Meta yet. Try again in a minute.', sid },
                    { status: 422 }
                );
            }

            const creativePayload = buildCarouselCreativePayload({
                adName, pageId, instagramActorId, destinationUrl, callToAction, urlParameters, enhancements,
                primaryTexts: primaryTexts as string[], headlines: headlines as string[],
                cards: carouselCards,
                cardThumbnails: videoChecks.map(r => r?.thumbnailUrl ?? null),
            });

            logger.info('publish', 'Creating AdCreative via child_attachments (carousel)', {
                sid,
                cardCount: carouselCards.length,
                videoCards: carouselCards.filter(c => c.type === 'video').length,
                headlinesCount: headlines.length,
                instagramActorId: instagramActorId || '(none)',
            });

            return createCreativeThenAd({ accessToken, adAccountId, adSetId, adName, pixelId, creativePayload, label: 'carousel', sid });
        }

        // 4. Single Image / Single Video (1 size, asset_feed_spec DEGREES_OF_FREEDOM, two-step)
        if (isSingleAd) {
            const firstVideoId = videoIds[0] as string | undefined;
            const firstImageHash = imageHashes[0] as string | undefined;
            let videoThumbnailUrl: string | null = null;

            if (adType === 'single_video' && firstVideoId) {
                logger.info('publish', 'Polling video processing status', { sid, videoId: firstVideoId });
                const result = await videoReady(firstVideoId);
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

            const built = buildSingleCreativePayload({
                adType, adName, pageId, instagramActorId, destinationUrl, callToAction, urlParameters, enhancements,
                primaryTexts: primaryTexts as string[], headlines: headlines as string[],
                firstImageHash, firstVideoId, videoThumbnailUrl,
            });
            if (!built.ok) {
                return NextResponse.json({ error: built.error, sid }, { status: 422 });
            }

            logger.info('publish', 'Creating AdCreative via asset_feed_spec (single ad)', {
                sid, adType,
                bodiesCount: primaryTexts.length, headlinesCount: headlines.length,
                hasVideo: !!firstVideoId, hasImage: !!firstImageHash,
                instagramActorId: instagramActorId || '(none)',
            });

            return createCreativeThenAd({
                accessToken, adAccountId, adSetId, adName, pixelId,
                creativePayload: built.creativePayload, label: adType, sid,
            });
        }

        return NextResponse.json({ error: 'Unknown ad type' }, { status: 400 });
    } catch (error) {
        if (error instanceof MetaGraphError) {
            logger.error('publish', 'Meta error while checking videos', { error: serializeError(error) });
            return metaErrorResponse(
                { error: { message: error.message, code: error.code, error_subcode: error.subcode } },
                error.code === 190 || error.code === 102 ? 401 : 400,
                'Failed to check the videos on Meta',
            );
        }
        logger.error('publish', 'Publish error', { error: serializeError(error) });
        return NextResponse.json({ error: 'Failed to publish ad' }, { status: 500 });
    }
});
