/**
 * Pure publish-wizard helpers, types, concurrency pool, error classifiers, and
 * asset-filename derivation. Kept free of React / Next.js imports so offline
 * tests can exercise them directly.
 */
import type { CallToAction } from '../../types';

// Keep rate-limit checks self-contained (verified in test-ad-creatives.mts to
// match rateLimit.ts) so offline tests can load this file with zero value imports.
const RATE_LIMIT_TEXT = /request limit|too many calls|rate limit/i;
const RATE_LIMIT_MESSAGE =
    "Meta's request limit was hit, so the rest of the batch wasn't started. Wait 10–15 minutes, then publish again (ads already published are skipped).";

function isRateLimitCode(code: unknown): boolean {
    const n = typeof code === 'string' ? Number(code) : code;
    if (typeof n !== 'number' || !Number.isFinite(n)) return false;
    return n === 4 || n === 17 || n === 32 || n === 613 || (n >= 80000 && n <= 80014);
}
function isRateLimitText(message: unknown): boolean {
    return typeof message === 'string' && RATE_LIMIT_TEXT.test(message);
}

export type CampaignTargetType = 'new' | 'existing';
export type CampaignType = 'ASC' | 'STANDARD';
export type CampaignObjective =
    | 'OUTCOME_AWARENESS'
    | 'OUTCOME_ENGAGEMENT'
    | 'OUTCOME_TRAFFIC'
    | 'OUTCOME_LEADS'
    | 'OUTCOME_SALES'
    | 'OUTCOME_APP_PROMOTION';
export type OptimizationGoal =
    | 'REACH'
    | 'THRUPLAY'
    | 'AD_RECALL_LIFT'
    | 'POST_ENGAGEMENT'
    | 'TWO_SECOND_CONTINUOUS_VIDEO_VIEWS'
    | 'LANDING_PAGE_VIEWS'
    | 'LINK_CLICKS'
    | 'LEAD_GENERATION'
    | 'QUALITY_LEAD'
    | 'CONVERSATIONS'
    | 'OFFSITE_CONVERSIONS'
    | 'VALUE';
export type SpecialAdCategory = 'FINANCIAL_PRODUCTS_SERVICES' | 'EMPLOYMENT' | 'HOUSING' | 'ISSUES_ELECTIONS_POLITICS';
export type ConversionEvent = 'PURCHASE' | 'ADD_TO_CART' | 'INITIATE_CHECKOUT' | 'COMPLETE_REGISTRATION' | 'LEAD' | 'OTHER';
export type BudgetLevel = 'campaign' | 'adset';
export type AdSetMode = 'existing' | 'new';

export interface CreativeEnhancements {
    enhance_cta: boolean;
    adapt_to_placement: boolean;
    product_extensions: boolean;
    video_auto_crop: boolean;
    show_summary: boolean;
    inline_comment: boolean;
    image_brightness_and_contrast: boolean;
    reveal_details_over_time: boolean;
    site_extensions: boolean;
    text_optimizations: boolean;
    image_animation: boolean;
    add_text_overlay: boolean;
    image_templates: boolean;
    image_touchups: boolean;
}

export interface WizardSettings {
    targetType: CampaignTargetType;
    existingCampaignId?: string;
    existingCampaignName?: string;
    existingCampaignObjective?: string;
    existingCampaignIsCBO?: boolean;
    existingCampaignSpecialAdCategories?: string[];
    adSetMode?: AdSetMode;
    newAdSetName?: string;
    existingAdSetId?: string;
    existingAdSetName?: string;

    campaignName: string;
    campaignType: CampaignType;
    adSetName: string;
    objective: CampaignObjective;
    optimizationGoal: OptimizationGoal;
    dailyBudget: number;
    budgetLevel: BudgetLevel;
    specialAdCategories: SpecialAdCategory[];
    pixelId?: string;
    conversionEvent: ConversionEvent;
    useIncrementalAttribution: boolean;
    enhancements: CreativeEnhancements;
    scheduledStartDate?: string;

    adOverrides: Record<string, {
        destinationUrl?: string;
        callToAction?: CallToAction;
    }>;
    destinationUrl?: string;
    callToAction?: CallToAction;
}

export interface AdPublishResult {
    rowId: string;
    adName: string;
    success: boolean;
    metaAdId?: string;
    error?: string;
    errorDetail?: string;
    warning?: string;
}

export interface PublishProgress {
    currentStep: 'campaign' | 'adSet' | 'assets' | 'ads' | 'complete' | 'stopped';
    campaignStatus: 'pending' | 'in-progress' | 'done' | 'error';
    adSetStatus: 'pending' | 'in-progress' | 'done' | 'error';
    assetsStatus?: 'pending' | 'in-progress' | 'done' | 'stopped';
    mediaTotal?: number;
    mediaCompleted?: number;
    currentMediaName?: string;
    currentMediaType?: 'video' | 'image';
    adsTotal: number;
    adsCompleted: number;
    adsInFlight?: number;
    currentAdName?: string;
    currentAdStage?: 'checking-video' | 'creating-ad' | 'renaming';
    /** Meta usage (% of the ad account's limit) the batch is waiting to drain, while pacing */
    pacingPct?: number;
}

export const ALL_ENHANCEMENTS_ON: CreativeEnhancements = {
    enhance_cta: true,
    adapt_to_placement: true,
    product_extensions: true,
    video_auto_crop: true,
    show_summary: true,
    inline_comment: true,
    image_brightness_and_contrast: true,
    reveal_details_over_time: true,
    site_extensions: true,
    text_optimizations: true,
    image_animation: true,
    add_text_overlay: true,
    image_templates: true,
    image_touchups: true,
};

/**
 * Run `worker` over `items` with at most `limit` in flight at once. Results are
 * written back by index (order preserved); an item skipped because `shouldStop`
 * fired is left `undefined`. In-flight work always finishes.
 */
export async function runPool<T, R>(
    items: T[],
    limit: number,
    worker: (item: T, index: number) => Promise<R>,
    shouldStop?: () => boolean,
): Promise<(R | undefined)[]> {
    const results: (R | undefined)[] = new Array(items.length);
    let next = 0;
    const runWorker = async () => {
        while (next < items.length) {
            if (shouldStop?.()) return;
            const i = next++;
            results[i] = await worker(items[i], i);
        }
    };
    await Promise.all(
        Array.from({ length: Math.min(limit, items.length) }, runWorker)
    );
    return results;
}

/** Sensible ad-set optimization defaults per campaign objective. */
export function deriveAdSetDefaults(objective: string | undefined): {
    optimizationGoal: OptimizationGoal;
    conversionEvent: ConversionEvent;
    needsPixel: boolean;
} {
    switch (objective) {
        case 'OUTCOME_SALES':
            return { optimizationGoal: 'OFFSITE_CONVERSIONS', conversionEvent: 'PURCHASE', needsPixel: true };
        case 'OUTCOME_LEADS':
            return { optimizationGoal: 'OFFSITE_CONVERSIONS', conversionEvent: 'LEAD', needsPixel: true };
        case 'OUTCOME_TRAFFIC':
            return { optimizationGoal: 'LANDING_PAGE_VIEWS', conversionEvent: 'PURCHASE', needsPixel: false };
        case 'OUTCOME_ENGAGEMENT':
            return { optimizationGoal: 'POST_ENGAGEMENT', conversionEvent: 'PURCHASE', needsPixel: false };
        case 'OUTCOME_AWARENESS':
            return { optimizationGoal: 'REACH', conversionEvent: 'PURCHASE', needsPixel: false };
        default:
            return { optimizationGoal: 'LINK_CLICKS', conversionEvent: 'PURCHASE', needsPixel: false };
    }
}

export function makeInitialSettings(campaignName: string, adSetName: string): WizardSettings {
    return {
        targetType: 'new',
        campaignName,
        campaignType: 'STANDARD',
        adSetName,
        adSetMode: 'existing',
        objective: 'OUTCOME_SALES',
        optimizationGoal: 'OFFSITE_CONVERSIONS',
        dailyBudget: 10,
        budgetLevel: 'campaign',
        specialAdCategories: [],
        conversionEvent: 'PURCHASE',
        useIncrementalAttribution: true,
        enhancements: { ...ALL_ENHANCEMENTS_ON },
        adOverrides: {},
        scheduledStartDate: undefined,
    };
}

/** Compute the publish/rename filename for one asset of an ad. */
export function computeAssetFileName(opts: {
    adName: string;
    assetIndex: number;
    totalAssets: number;
    assetType: 'image' | 'video';
    originalName?: string;
    stackInfo?: { index: number; tag?: string };
    singleTag?: string;
}): string {
    const { adName, assetIndex, totalAssets, assetType, originalName, stackInfo, singleTag } = opts;
    const suffix = totalAssets <= 1 ? ''
        : stackInfo
            ? `_${stackInfo.index + 1}${stackInfo.tag ? `_${stackInfo.tag}` : ''}`
            : singleTag
                ? `_${singleTag}`
                : `_${assetIndex + 1}`;
    const extMatch = originalName?.match(/\.([a-z0-9]{2,5})$/i);
    const ext = extMatch ? extMatch[1].toLowerCase() : assetType === 'video' ? 'mp4' : 'jpg';
    return `${adName}${suffix}.${ext}`;
}

/** Read a slot's effective text, keeping deliberately cleared customized slots blank. */
export function getPublishSlotText(
    slot: { isCustomized?: boolean; localText?: string; masterItem: { text: string } } | null
): string | null {
    if (!slot) return null;
    return slot.isCustomized ? (slot.localText ?? '') : slot.masterItem.text;
}

/** Translate a Meta / upload / server publish error into plain language. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function classifyPublishError(data: any): string {
    const msg = (data?.error || data?.details?.message || '').toLowerCase();
    const code = data?.errorCode || data?.details?.code;
    const subcode = data?.details?.error_subcode;

    if (data?.code === 'TOKEN_STORE_UNAVAILABLE') {
        return 'The server could not reach the Meta token store (503). Reconnecting will not help — try again in a moment.';
    }
    if (isRateLimitCode(code) || isRateLimitText(msg)) {
        return RATE_LIMIT_MESSAGE;
    }
    if (code === 190 || code === 102 || data?.code === 'TOKEN_EXPIRED' || (msg.includes('token') && msg.includes('expir'))) {
        return 'Your Meta access token has expired. Close this dialog, reconnect Meta, and try again.';
    }
    if (msg.includes('failed processing')) {
        return 'Meta could not process this video. Re-upload the file (or export it again) and publish this ad again.';
    }
    if (msg.includes('video') && (msg.includes('not ready') || msg.includes('processing') || msg.includes('thumbnail'))) {
        return 'Meta is still processing this video, which can take several minutes for large files. Wait a few minutes and publish this ad again.';
    }
    if (subcode === 1885553 || msg.includes('dynamic creative')) {
        return 'The target ad set has a Dynamic Creative restriction (1 ad per set). Try publishing to a different ad set or create a new campaign.';
    }
    if (code === 10 || code === 200 || msg.includes('permission')) {
        return 'Your Meta account may not have permission for this ad account. Check your permissions in Business Manager.';
    }
    if (code === 100 && !subcode && !data?.details?.error_user_msg) {
        return 'Meta rejected part of this ad. Check the image, text, URL and format.';
    }
    if (msg.includes('transfer') || msg.includes('drive')) {
        return 'Copying the file from Drive to Meta failed. Reconnect Drive and publish again.';
    }
    const userTitle = data?.details?.error_user_title;
    const userMsg = data?.details?.error_user_msg;
    if (userTitle || userMsg) {
        return `Meta: ${[userTitle, userMsg].filter(Boolean).join(' — ')}`;
    }
    return `Meta returned an error: "${data?.error || 'Unknown error'}". Check the ad's content (URL, copy, image) and try again.`;
}

/** Raw error line (message + code/subcode/trace) shown under the plain-language explanation. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function rawPublishError(data: any): string {
    const d = data?.details;
    const code = d?.code ?? data?.errorCode;
    const codes = [
        code && `code ${code}`,
        d?.error_subcode && `subcode ${d.error_subcode}`,
        d?.fbtrace_id && `trace ${d.fbtrace_id}`,
    ].filter(Boolean).join(', ');
    return `${data?.error || 'Failed to create ad'}${codes ? ` (${codes})` : ''}`;
}
