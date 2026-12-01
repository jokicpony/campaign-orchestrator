/**
 * Pure Meta ad-creative and ad-payload builders.
 *
 * Kept free of runtime imports (type imports only) so offline tests can load
 * it directly with `node --experimental-strip-types`.
 */
import type { MultiMediaItem } from './multiMedia';

/** Every ad type the app publishes. Flexible (creative_asset_groups_spec) was retired in Nov 2026. */
export const PUBLISHABLE_AD_TYPES = ['multi_media', 'carousel', 'single_image', 'single_video'] as const;
export type PublishableAdType = (typeof PUBLISHABLE_AD_TYPES)[number];

/** Every ad is created PAUSED, whatever the request says. */
export const PUBLISH_STATUS = 'PAUSED' as const;

/** Same constant as CAROUSEL_MAX_CARDS in types/ad-types.ts (verified in test-ad-creatives). */
export const CREATIVE_CAROUSEL_MAX_CARDS = 10;

export const ENHANCEMENT_KEYS = [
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

export interface CarouselCard {
    type: 'image' | 'video';
    hash?: string;
    videoId?: string;
}

export function buildCreativeFeatures(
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

export function buildTrackingSpecs(pixelId: string): Record<string, string> {
    return pixelId
        ? { tracking_specs: JSON.stringify([{ 'action.type': ['offsite_conversion'], fb_pixel: [pixelId] }]) }
        : {};
}

export function buildAdFromCreativeIdPayload(opts: {
    adName: string;
    adSetId: string;
    creativeId: string;
    pixelId: string;
}): Record<string, string> {
    return {
        name: opts.adName,
        adset_id: opts.adSetId,
        status: PUBLISH_STATUS,
        creative: JSON.stringify({ creative_id: opts.creativeId }),
        ...buildTrackingSpecs(opts.pixelId),
    };
}

export function buildSizedSingleAdPayload(opts: {
    type: 'image' | 'video';
    adSetId: string;
    adName: string;
    pageId: string;
    instagramActorId: string;
    pixelId: string;
    urlParameters: string;
    enhancements: Record<string, boolean>;
    assetFeedSpec: Record<string, unknown>;
}): Record<string, string> {
    const isVideo = opts.type === 'video';
    const creative: Record<string, unknown> = {
        name: `${opts.adName} - Creative`,
        object_story_spec: {
            page_id: opts.pageId,
            ...(opts.instagramActorId && { instagram_user_id: opts.instagramActorId }),
        },
        asset_feed_spec: opts.assetFeedSpec,
    };

    const creativeFeatures = buildCreativeFeatures(opts.enhancements, isVideo);
    if (Object.keys(creativeFeatures).length > 0) {
        creative.degrees_of_freedom_spec = { creative_features_spec: creativeFeatures };
    }
    if (opts.urlParameters) creative.url_tags = opts.urlParameters;

    return {
        name: opts.adName,
        adset_id: opts.adSetId,
        status: PUBLISH_STATUS,
        creative: JSON.stringify(creative),
        ...buildTrackingSpecs(opts.pixelId),
    };
}

export function buildMultiMediaAdPayload(opts: {
    adSetId: string;
    adName: string;
    pageId: string;
    instagramActorId: string;
    pixelId: string;
    destinationUrl: string;
    callToAction: string;
    urlParameters: string;
    enhancements: Record<string, boolean>;
    mediaSourcingSpec: Record<string, unknown>;
    items: (MultiMediaItem & { thumbnailUrl?: string | null })[];
}): Record<string, string> {
    const primary = opts.items[0];
    const callToActionSpec = {
        type: opts.callToAction,
        value: { link: opts.destinationUrl },
    };

    const objectStorySpec: Record<string, unknown> = {
        page_id: opts.pageId,
        ...(opts.instagramActorId && { instagram_user_id: opts.instagramActorId }),
    };
    if (primary.type === 'video') {
        objectStorySpec.video_data = {
            video_id: primary.videoId,
            image_url: primary.thumbnailUrl,
            call_to_action: callToActionSpec,
        };
    } else {
        objectStorySpec.link_data = {
            link: opts.destinationUrl,
            image_hash: primary.hash,
            call_to_action: callToActionSpec,
        };
    }

    const creativeObject: Record<string, unknown> = {
        name: `${opts.adName} - Creative`,
        object_story_spec: objectStorySpec,
        media_sourcing_spec: opts.mediaSourcingSpec,
        ...(opts.instagramActorId && { instagram_user_id: opts.instagramActorId }),
    };

    const creativeFeatures = buildCreativeFeatures(
        opts.enhancements,
        opts.items.some(item => item.type === 'video')
    );
    if (Object.keys(creativeFeatures).length > 0) {
        creativeObject.degrees_of_freedom_spec = { creative_features_spec: creativeFeatures };
    }
    if (opts.urlParameters) creativeObject.url_tags = opts.urlParameters;

    return {
        name: opts.adName,
        adset_id: opts.adSetId,
        status: PUBLISH_STATUS,
        creative: JSON.stringify(creativeObject),
        ...buildTrackingSpecs(opts.pixelId),
    };
}

export function buildCarouselCreativePayload(opts: {
    adName: string;
    pageId: string;
    instagramActorId: string;
    destinationUrl: string;
    callToAction: string;
    urlParameters: string;
    enhancements: Record<string, boolean>;
    primaryTexts: string[];
    headlines: string[];
    cards: CarouselCard[];
    cardThumbnails: (string | null)[];
}): Record<string, string> {
    const carouselCards = opts.cards.slice(0, CREATIVE_CAROUSEL_MAX_CARDS);
    const childAttachments = carouselCards.map((card, i) => {
        // Card i pairs strictly with headline i — never borrow a neighbour's headline.
        const cardHeadline = typeof opts.headlines[i] === 'string' ? opts.headlines[i].trim() : '';
        return {
            link: opts.destinationUrl,
            ...(cardHeadline && { name: cardHeadline }),
            ...(card.type === 'video' && card.videoId
                // child_attachments takes `picture` (a URL) or `image_hash`, NOT `image_url`.
                ? { video_id: card.videoId, ...(opts.cardThumbnails[i] && { picture: opts.cardThumbnails[i] }) }
                : { image_hash: card.hash }),
            call_to_action: {
                type: opts.callToAction,
                value: { link: opts.destinationUrl },
            },
        };
    });

    const objectStorySpec: Record<string, unknown> = {
        page_id: opts.pageId,
        ...(opts.instagramActorId && { instagram_user_id: opts.instagramActorId }),
        link_data: {
            link: opts.destinationUrl,
            message: opts.primaryTexts[0] || '',
            child_attachments: childAttachments,
            multi_share_end_card: false,
        },
    };

    const creativePayload: Record<string, string> = {
        name: `${opts.adName} - Creative`,
        object_story_spec: JSON.stringify(objectStorySpec),
        ...(opts.instagramActorId && { instagram_user_id: opts.instagramActorId }),
    };

    const creativeFeatures = buildCreativeFeatures(
        opts.enhancements,
        carouselCards.some(c => c.type === 'video')
    );
    if (Object.keys(creativeFeatures).length > 0) {
        creativePayload.degrees_of_freedom_spec = JSON.stringify({
            creative_features_spec: creativeFeatures,
        });
    }
    if (opts.urlParameters) creativePayload.url_tags = opts.urlParameters;
    return creativePayload;
}

export function buildSingleCreativePayload(opts: {
    adType: 'single_image' | 'single_video';
    adName: string;
    pageId: string;
    instagramActorId: string;
    destinationUrl: string;
    callToAction: string;
    urlParameters: string;
    enhancements: Record<string, boolean>;
    primaryTexts: string[];
    headlines: string[];
    firstImageHash?: string;
    firstVideoId?: string;
    videoThumbnailUrl?: string | null;
}): { ok: true; creativePayload: Record<string, string> } | { ok: false; error: string } {
    const assetFeedSpec: Record<string, unknown> = {
        bodies: opts.primaryTexts.slice(0, 5).map(text => ({ text })),
        titles: opts.headlines.slice(0, 5).map(text => ({ text })),
        optimization_type: 'DEGREES_OF_FREEDOM',
    };

    const objectStorySpec: Record<string, unknown> = {
        page_id: opts.pageId,
        ...(opts.instagramActorId && { instagram_user_id: opts.instagramActorId }),
    };

    if (opts.adType === 'single_video' && opts.firstVideoId && !opts.videoThumbnailUrl) {
        return { ok: false, error: 'The video has no thumbnail on Meta yet. Try again in a minute.' };
    }
    if (opts.adType === 'single_video' && opts.firstVideoId) {
        objectStorySpec.video_data = {
            video_id: opts.firstVideoId,
            call_to_action: {
                type: opts.callToAction,
                value: { link: opts.destinationUrl },
            },
            ...(opts.videoThumbnailUrl && { image_url: opts.videoThumbnailUrl }),
        };
    } else if (opts.adType === 'single_image' && opts.firstImageHash) {
        objectStorySpec.link_data = {
            link: opts.destinationUrl,
            image_hash: opts.firstImageHash,
            call_to_action: {
                type: opts.callToAction,
                value: { link: opts.destinationUrl },
            },
        };
    }

    if (!objectStorySpec.video_data && !objectStorySpec.link_data) {
        return {
            ok: false,
            error: `This ${opts.adType} ad has no usable ${opts.adType === 'single_video' ? 'video' : 'image'} asset — check that the asset type matches the ad type.`,
        };
    }

    const creativePayload: Record<string, string> = {
        name: `${opts.adName} - Creative`,
        object_story_spec: JSON.stringify(objectStorySpec),
        asset_feed_spec: JSON.stringify(assetFeedSpec),
        ...(opts.instagramActorId && { instagram_user_id: opts.instagramActorId }),
    };

    const creativeFeatures = buildCreativeFeatures(opts.enhancements, opts.adType === 'single_video');
    if (Object.keys(creativeFeatures).length > 0) {
        creativePayload.degrees_of_freedom_spec = JSON.stringify({
            creative_features_spec: creativeFeatures,
        });
    }
    if (opts.urlParameters) creativePayload.url_tags = opts.urlParameters;
    return { ok: true, creativePayload };
}
