/**
 * Meta Marketing API Client
 * 
 * Handles all interactions with Meta's Graph API for marketing purposes.
 * Used server-side only to protect access tokens.
 */

import {
    MetaAdAccount,
    MetaAdInsight,
    MetaAdCreative,
    MetaTopPerformer,
    TopPerformersOptions,
    MetaTokenResponse,
    MetaApiError,
    MetaPage,
    MetaCampaign,
    MetaAdSet,
} from './types';
import { logger, serializeError } from '@/lib/logger';
import { GRAPH_API_BASE } from './constants';
import { isMetaRateLimit } from './rateLimit';
import { noteMetaUsage } from '@/lib/server/metaUsage';

const MAX_GRAPH_PAGES = 50;

function parsePurchaseRoas(entries?: Array<{ action_type?: string; value?: string }>): number | undefined {
    if (!Array.isArray(entries) || entries.length === 0) return undefined;
    const picked = entries.find(e => e.action_type === 'omni_purchase') ?? entries[0];
    const n = parseFloat(picked?.value ?? '');
    return Number.isFinite(n) && n > 0 ? n : undefined;
}

/**
 * Check if response is a Meta API error
 */
function isMetaError(data: unknown): data is MetaApiError {
    return typeof data === 'object' && data !== null && 'error' in data;
}

/**
 * Error thrown by graphFetch. Carries Meta's numeric error code so callers can
 * branch on it instead of pattern-matching the (localized, free-form) message.
 */
export class MetaGraphError extends Error {
    code?: number;
    subcode?: number;

    constructor(message: string, code?: number, subcode?: number) {
        super(message);
        this.name = 'MetaGraphError';
        this.code = code;
        this.subcode = subcode;
    }
}

/**
 * True when Meta rejected the access token itself (expired, revoked, or
 * malformed) — i.e. the user must reconnect. Meta reports all of these as
 * OAuthException code 190; 102 is the legacy session-key equivalent.
 */
export function isMetaTokenError(error: unknown): boolean {
    return error instanceof MetaGraphError && (error.code === 190 || error.code === 102);
}

/**
 * Make authenticated request to Meta Graph API.
 * Validates absolute paging.next URLs stay on https://graph.facebook.com and
 * strips any embedded access_token query param since auth travels in the header.
 */
async function graphFetch<T>(
    endpoint: string,
    accessToken: string,
    options?: RequestInit
): Promise<T> {
    let url: string;
    if (endpoint.startsWith('http')) {
        const parsed = new URL(endpoint);
        if (parsed.protocol !== 'https:' || parsed.hostname !== 'graph.facebook.com') {
            throw new Error('Refusing to follow non-Graph pagination URL');
        }
        parsed.searchParams.delete('access_token');
        url = parsed.toString();
    } else {
        url = `${GRAPH_API_BASE}${endpoint}`;
    }

    const signal = options?.signal
        ? AbortSignal.any([options.signal, AbortSignal.timeout(30_000)])
        : AbortSignal.timeout(30_000);
    const response = await fetch(url, {
        ...options,
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
            ...options?.headers,
        },
        signal,
    });

    const data = await response.json().catch(() => null);
    noteMetaUsage(response, url.replace(GRAPH_API_BASE, '').split('?')[0], !response.ok || isMetaError(data));

    if (isMetaError(data)) {
        logger.error('meta', 'API Error', { error: data.error });
        throw new MetaGraphError(
            `Meta API Error: ${data.error.message}`,
            data.error.code,
            data.error.error_subcode
        );
    }

    if (!response.ok || !data) {
        throw new MetaGraphError(`Meta API returned HTTP ${response.status}`, response.status);
    }

    return data as T;
}

/**
 * Exchange short-lived token for long-lived token (POST form body so neither
 * client_secret nor fb_exchange_token appear in a URL string).
 */
export async function exchangeForLongLivedToken(
    shortLivedToken: string,
    appId: string,
    appSecret: string
): Promise<MetaTokenResponse> {
    const params = new URLSearchParams({
        grant_type: 'fb_exchange_token',
        client_id: appId,
        client_secret: appSecret,
        fb_exchange_token: shortLivedToken,
    });

    const response = await fetch(`${GRAPH_API_BASE}/oauth/access_token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: params.toString(),
        signal: AbortSignal.timeout(20_000),
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok || isMetaError(data)) {
        const msg = isMetaError(data) ? data.error.message : `HTTP ${response.status}`;
        throw new Error(`Token exchange failed: ${msg}`);
    }

    return data as MetaTokenResponse;
}

/**
 * Get user info from access token
 */
export async function getUserInfo(
    accessToken: string
): Promise<{ id: string; name: string }> {
    return graphFetch<{ id: string; name: string }>(
        '/me?fields=id,name',
        accessToken
    );
}

/**
 * Get all ad accounts accessible by the user
 */
export async function getAdAccounts(
    accessToken: string
): Promise<MetaAdAccount[]> {
    interface AdAccountData {
        id: string;
        account_id: string;
        name: string;
        business_name?: string;
        currency: string;
        timezone_id: number;
        timezone_name: string;
    }

    interface AdAccountsResponse {
        data: AdAccountData[];
        paging?: { next?: string };
    }

    const accounts: MetaAdAccount[] = [];
    let nextUrl: string | null = '/me/adaccounts?fields=id,account_id,name,business_name,currency,timezone_id,timezone_name&limit=100';

    for (let page = 0; nextUrl && page < MAX_GRAPH_PAGES; page++) {
        const result: AdAccountsResponse = await graphFetch<AdAccountsResponse>(nextUrl, accessToken);

        accounts.push(
            ...result.data.map((acc: AdAccountData) => ({
                id: acc.id,
                accountId: acc.account_id,
                name: acc.name,
                ...(acc.business_name !== undefined && { businessName: acc.business_name }),
                currency: acc.currency,
                timezoneId: acc.timezone_id,
                timezoneName: acc.timezone_name,
            }))
        );

        nextUrl = result.paging?.next || null;
    }

    return accounts;
}

/**
 * Get top performing ads by spend with their insights (without breakdown)
 * Used as fallback for non-Dynamic Creative ads
 */
export async function getTopPerformingAds(
    accessToken: string,
    options: TopPerformersOptions,
    signal?: AbortSignal,
): Promise<MetaAdInsight[]> {
    const { adAccountId, datePreset = 'last_90d', limit = 50, sortBy = 'spend' } = options;

    // Build fields for insights request
    const insightFields = [
        'ad_id',
        'ad_name',
        'campaign_id',
        'campaign_name',
        'adset_id',
        'adset_name',
        'spend',
        'impressions',
        'clicks',
        'ctr',
        'cpc',
        'reach',
        'purchase_roas',
    ].join(',');

    const params = new URLSearchParams({
        level: 'ad',
        fields: insightFields,
        date_preset: datePreset,
        sort: `${sortBy}_descending`,
        limit: limit.toString(),
        filtering: JSON.stringify([
            { field: 'spend', operator: 'GREATER_THAN', value: '0' }
        ]),
    });

    interface InsightsResponse {
        data: Array<{
            ad_id: string;
            ad_name: string;
            campaign_id: string;
            campaign_name: string;
            adset_id: string;
            adset_name: string;
            spend: string;
            impressions: string;
            clicks: string;
            ctr: string;
            cpc: string;
            reach: string;
            purchase_roas?: Array<{ action_type?: string; value?: string }>;
        }>;
    }

    const response = await graphFetch<InsightsResponse>(
        `/${adAccountId}/insights?${params.toString()}`,
        accessToken,
        signal ? { signal } : undefined,
    );

    return response.data.map((insight) => ({
        adId: insight.ad_id,
        adName: insight.ad_name,
        campaignId: insight.campaign_id,
        campaignName: insight.campaign_name,
        adsetId: insight.adset_id,
        adsetName: insight.adset_name,
        spend: parseFloat(insight.spend) || 0,
        impressions: parseInt(insight.impressions) || 0,
        clicks: parseInt(insight.clicks) || 0,
        ctr: parseFloat(insight.ctr) || 0,
        cpc: parseFloat(insight.cpc) || 0,
        reach: parseInt(insight.reach) || 0,
        roas: parsePurchaseRoas(insight.purchase_roas),
    }));
}

/**
 * Asset breakdown result from insights API
 */
interface AssetBreakdownInsight {
    adId: string;
    adName: string;
    campaignId: string;
    campaignName: string;
    assetId: string;
    assetText?: string; // Present when Meta returns the asset's text inline
    spend: number;
    impressions: number;
    clicks: number;
    roas?: number;
}

/**
 * Value of a body_asset / title_asset breakdown. Meta returns an object
 * ({ text, id }); the plain-string form is tolerated defensively.
 */
type BreakdownAssetValue = { id?: string; text?: string } | string;

type NameFilterField = 'ad.name' | 'campaign.name';

/**
 * Get insights with asset breakdown (body_asset or title_asset)
 */
async function getInsightsWithAssetBreakdown(
    accessToken: string,
    adAccountId: string,
    breakdown: 'body_asset' | 'title_asset',
    datePreset: string,
    limit: number,
    /** Only ads whose ad or campaign name contains this (Meta filters, so every ad is searched). */
    nameFilter?: { field: NameFilterField; value: string },
    /** Throw instead of returning [] (so a filtered read can fall back). */
    rethrow = false,
    signal?: AbortSignal,
): Promise<AssetBreakdownInsight[]> {
    const buildParams = (includeRoas: boolean) => new URLSearchParams({
        level: 'ad',
        fields: [
            'ad_id',
            'ad_name',
            'campaign_id',
            'campaign_name',
            'spend',
            'impressions',
            'clicks',
            ...(includeRoas ? ['purchase_roas'] : []),
        ].join(','),
        date_preset: datePreset,
        breakdowns: breakdown,
        sort: 'spend_descending',
        limit: limit.toString(),
        filtering: JSON.stringify([
            { field: 'spend', operator: 'GREATER_THAN', value: '0' },
            ...(nameFilter ? [{ field: nameFilter.field, operator: 'CONTAIN', value: nameFilter.value }] : []),
        ]),
    });

    interface BreakdownResponse {
        data: Array<{
            ad_id: string;
            ad_name: string;
            campaign_id: string;
            campaign_name: string;
            body_asset?: BreakdownAssetValue;
            title_asset?: BreakdownAssetValue;
            spend: string;
            impressions: string;
            clicks: string;
            purchase_roas?: Array<{ action_type?: string; value?: string }>;
        }>;
    }

    try {
        let response: BreakdownResponse;
        try {
            response = await graphFetch<BreakdownResponse>(
                `/${adAccountId}/insights?${buildParams(true).toString()}`,
                accessToken,
                signal ? { signal } : undefined,
            );
        } catch (err) {
            // Never swallow token expiry, rate limits, or request aborts; only retry without
            // purchase_roas if Meta rejects that field on asset breakdowns (code 100).
            if (signal?.aborted || isMetaTokenError(err) || (err instanceof MetaGraphError && isMetaRateLimit(err.code))) {
                throw err;
            }
            if (err instanceof MetaGraphError && err.code === 100 && /purchase_roas/i.test(err.message)) {
                response = await graphFetch<BreakdownResponse>(
                    `/${adAccountId}/insights?${buildParams(false).toString()}`,
                    accessToken,
                    signal ? { signal } : undefined,
                );
            } else {
                throw err;
            }
        }

        logger.debug('meta', `${breakdown} breakdown`, { rowCount: response.data.length });

        if (response.data.length > 0) {
            logger.debug('meta', `Sample ${breakdown} asset ID`, { assetId: response.data[0][breakdown] });
        }

        const results = response.data
            .map((row) => {
                const asset = row[breakdown];
                const assetId = typeof asset === 'string' ? asset : asset?.id ?? '';
                const assetText = typeof asset === 'object' ? asset?.text || undefined : undefined;
                return {
                    adId: row.ad_id,
                    adName: row.ad_name,
                    campaignId: row.campaign_id,
                    campaignName: row.campaign_name,
                    assetId,
                    assetText,
                    spend: parseFloat(row.spend) || 0,
                    impressions: parseInt(row.impressions) || 0,
                    clicks: parseInt(row.clicks) || 0,
                    roas: parsePurchaseRoas(row.purchase_roas),
                };
            })
            .filter(row => row.assetId || row.assetText); // Only include rows with the asset breakdown

        logger.debug('meta', `${breakdown} breakdown results`, { count: results.length });
        return results;
    } catch (error) {
        logger.error('meta', `Failed to get ${breakdown} breakdown`, { nameFilter, error: serializeError(error) });
        if (signal?.aborted || isMetaTokenError(error) || (error instanceof MetaGraphError && isMetaRateLimit(error.code)) || rethrow) {
            throw error;
        }
        return [];
    }
}

/**
 * Get asset feed spec for ads to resolve asset IDs to text.
 * Uses Meta's multi-ID endpoint (/?ids=a,b,c) in batches of 50 to avoid N+1 fan-out.
 */
async function getAssetFeedSpecs(
    accessToken: string,
    adIds: string[],
    signal?: AbortSignal,
): Promise<Map<string, { bodies: Map<string, string>; titles: Map<string, string>; adName: string; campaignName: string }>> {
    const assetFeeds = new Map<string, { bodies: Map<string, string>; titles: Map<string, string>; adName: string; campaignName: string }>();

    interface AssetItem {
        text?: string;
        hash?: string;
        url_tags?: string;
    }

    interface AdWithAssetFeed {
        id: string;
        name: string;
        campaign?: { name: string };
        creative?: {
            id: string;
            asset_feed_spec?: {
                bodies?: AssetItem[];
                titles?: AssetItem[];
            };
            // For non-dynamic creatives
            body?: string;
            title?: string;
            object_story_spec?: {
                link_data?: {
                    message?: string;
                    name?: string;
                    // Carousel cards — headlines live per-card here
                    child_attachments?: Array<{ name?: string }>;
                };
                video_data?: { message?: string; title?: string };
            };
        };
    }

    const recordAdFeed = (adId: string, response: AdWithAssetFeed) => {
        const bodies = new Map<string, string>();
        const titles = new Map<string, string>();
        const creative = response.creative;

        if (creative?.asset_feed_spec) {
            creative.asset_feed_spec.bodies?.forEach((body, idx) => {
                if (body.text) {
                    bodies.set(String(idx), body.text);
                    if (body.hash) bodies.set(body.hash, body.text);
                }
            });
            creative.asset_feed_spec.titles?.forEach((title, idx) => {
                if (title.text) {
                    titles.set(String(idx), title.text);
                    if (title.hash) titles.set(title.hash, title.text);
                }
            });
            logger.debug('meta', `Ad ${adId} asset_feed_spec`, { bodiesCount: bodies.size, titlesCount: titles.size });
        } else if (creative) {
            const bodyText = creative.body ||
                creative.object_story_spec?.link_data?.message ||
                creative.object_story_spec?.video_data?.message;
            const titleText = creative.title ||
                creative.object_story_spec?.link_data?.name ||
                creative.object_story_spec?.video_data?.title;

            if (bodyText) {
                bodies.set('0', bodyText);
                bodies.set('', bodyText);
            }
            if (titleText) {
                titles.set('0', titleText);
                titles.set('', titleText);
            }

            const childAttachments = creative.object_story_spec?.link_data?.child_attachments;
            if (childAttachments?.length) {
                childAttachments.forEach((card, idx) => {
                    if (card.name) titles.set(String(idx), card.name);
                });
                const firstCardName = childAttachments.find(c => c.name)?.name;
                if (firstCardName && !titles.has('')) {
                    titles.set('', firstCardName);
                }
            }
        }

        assetFeeds.set(adId, {
            bodies,
            titles,
            adName: response.name,
            campaignName: response.campaign?.name || '',
        });
    };

    const fields = 'id,name,campaign{name},creative{id,body,title,asset_feed_spec,object_story_spec}';
    const batchSize = 50;
    for (let i = 0; i < adIds.length; i += batchSize) {
        if (signal?.aborted) break;
        const batch = adIds.slice(i, i + batchSize);
        try {
            const multi = await graphFetch<Record<string, AdWithAssetFeed>>(
                `/?ids=${encodeURIComponent(batch.join(','))}&fields=${encodeURIComponent(fields)}`,
                accessToken,
                signal ? { signal } : undefined,
            );
            for (const [adId, adData] of Object.entries(multi)) {
                if (adData && typeof adData === 'object') {
                    recordAdFeed(adId, adData);
                }
            }
        } catch (error) {
            if (signal?.aborted || isMetaTokenError(error) || (error instanceof MetaGraphError && isMetaRateLimit(error.code))) {
                throw error;
            }
            // One inaccessible/deleted ID can fail a multi-ID batch — fall back for this batch only
            logger.warn('meta', 'Multi-ID asset feed batch failed; falling back per-ad for batch', {
                batchSize: batch.length, error: serializeError(error),
            });
            for (const adId of batch) {
                if (signal?.aborted) break;
                try {
                    const single = await graphFetch<AdWithAssetFeed>(
                        `/${adId}?fields=${encodeURIComponent(fields)}`,
                        accessToken,
                        signal ? { signal } : undefined,
                    );
                    recordAdFeed(adId, single);
                } catch (singleErr) {
                    if (signal?.aborted || isMetaTokenError(singleErr) || (singleErr instanceof MetaGraphError && isMetaRateLimit(singleErr.code))) {
                        throw singleErr;
                    }
                    logger.error('meta', `Failed to fetch asset feed for ad ${adId}`, { error: serializeError(singleErr) });
                }
            }
        }
    }

    return assetFeeds;
}

/**
 * Get creative details for specific ads (fallback for non-DC ads).
 * Uses Meta's multi-ID endpoint (/?ids=a,b,c) in batches of 50.
 */
export async function getAdCreatives(
    accessToken: string,
    adIds: string[],
    signal?: AbortSignal,
): Promise<Map<string, MetaAdCreative>> {
    const creatives = new Map<string, MetaAdCreative>();

    interface AdCreativeResponse {
        id: string;
        creative?: {
            id: string;
            name?: string;
            body?: string;
            title?: string;
            call_to_action_type?: string;
            object_story_spec?: {
                link_data?: {
                    message?: string;
                    name?: string;
                    link?: string;
                    call_to_action?: { type?: string };
                    child_attachments?: Array<{ name?: string }>;
                };
                video_data?: {
                    message?: string;
                    title?: string;
                    link_url?: string;
                    call_to_action?: { type?: string };
                };
            };
            effective_object_story_id?: string;
            thumbnail_url?: string;
        };
    }

    const recordCreative = (adId: string, response: AdCreativeResponse) => {
        const creative = response.creative;
        if (!creative) return;
        const storySpec = creative.object_story_spec;
        const linkData = storySpec?.link_data;
        const videoData = storySpec?.video_data;

        creatives.set(adId, {
            id: creative.id,
            name: creative.name,
            body: creative.body || linkData?.message || videoData?.message,
            title: creative.title || linkData?.name || videoData?.title ||
                (linkData?.child_attachments?.map(c => c.name).filter(Boolean).join(' | ') || undefined),
            callToActionType: creative.call_to_action_type ||
                linkData?.call_to_action?.type ||
                videoData?.call_to_action?.type,
            linkUrl: linkData?.link || videoData?.link_url,
            thumbnailUrl: creative.thumbnail_url,
        });
    };

    const fields = 'creative{id,name,body,title,call_to_action_type,object_story_spec,thumbnail_url}';
    const batchSize = 50;
    for (let i = 0; i < adIds.length; i += batchSize) {
        if (signal?.aborted) break;
        const batch = adIds.slice(i, i + batchSize);
        try {
            const multi = await graphFetch<Record<string, AdCreativeResponse>>(
                `/?ids=${encodeURIComponent(batch.join(','))}&fields=${encodeURIComponent(fields)}`,
                accessToken,
                signal ? { signal } : undefined,
            );
            for (const [adId, adData] of Object.entries(multi)) {
                if (adData && typeof adData === 'object') {
                    recordCreative(adId, adData);
                }
            }
        } catch (error) {
            if (signal?.aborted || isMetaTokenError(error) || (error instanceof MetaGraphError && isMetaRateLimit(error.code))) {
                throw error;
            }
            logger.warn('meta', 'Multi-ID creative batch failed; falling back per-ad for batch', {
                batchSize: batch.length, error: serializeError(error),
            });
            for (const adId of batch) {
                if (signal?.aborted) break;
                try {
                    const single = await graphFetch<AdCreativeResponse>(
                        `/${adId}?fields=${encodeURIComponent(fields)}`,
                        accessToken,
                        signal ? { signal } : undefined,
                    );
                    recordCreative(adId, single);
                } catch (singleErr) {
                    if (signal?.aborted || isMetaTokenError(singleErr) || (singleErr instanceof MetaGraphError && isMetaRateLimit(singleErr.code))) {
                        throw singleErr;
                    }
                    logger.error('meta', `Failed to fetch creative for ad ${adId}`, { error: serializeError(singleErr) });
                }
            }
        }
    }

    return creatives;
}

/**
 * Get top performers with asset-level breakdowns for Dynamic Creative
 * Combines insights + creative asset data for accurate copy attribution
 */
export async function getTopPerformers(
    accessToken: string,
    options: TopPerformersOptions,
    signal?: AbortSignal,
): Promise<MetaTopPerformer[]> {
    const { adAccountId, datePreset = 'last_90d', limit = 200, productFilter } = options;

    // Steps 1–2: insights with body_asset (primary text) and title_asset
    // (headline) breakdowns. With a product filter, Meta does the matching
    // (ad name OR campaign name contains it), so every ad in the window is
    // searched, not just the account's top spenders. Meta ANDs its filters,
    // so the OR is two reads per breakdown, merged. If a filtered read fails,
    // fall back to the unfiltered top spenders; the caller filters those too.
    const filter = productFilter?.trim();
    const readBreakdown = async (breakdown: 'body_asset' | 'title_asset'): Promise<AssetBreakdownInsight[]> => {
        if (!filter) return getInsightsWithAssetBreakdown(accessToken, adAccountId, breakdown, datePreset, limit, undefined, false, signal);
        try {
            const [byAd, byCampaign] = await Promise.all((['ad.name', 'campaign.name'] as const).map(field =>
                getInsightsWithAssetBreakdown(accessToken, adAccountId, breakdown, datePreset, limit, { field, value: filter }, true, signal)));
            const seen = new Set<string>();
            return [...byAd, ...byCampaign]
                .filter(row => {
                    const key = `${row.adId}:${row.assetId}:${row.assetText ?? ''}`;
                    if (seen.has(key)) return false;
                    seen.add(key);
                    return true;
                })
                .sort((a, b) => b.spend - a.spend);
        } catch (err) {
            if (signal?.aborted || isMetaTokenError(err) || (err instanceof MetaGraphError && isMetaRateLimit(err.code))) {
                throw err;
            }
            logger.warn('meta', 'Filtered top performers read failed; using the top spenders instead', { breakdown });
            return getInsightsWithAssetBreakdown(accessToken, adAccountId, breakdown, datePreset, limit, undefined, false, signal);
        }
    };
    const [bodyInsights, titleInsights] = await Promise.all([readBreakdown('body_asset'), readBreakdown('title_asset')]);

    // Step 3: Collect ad IDs whose asset text wasn't returned inline — only
    // those need their creative fetched to resolve the asset ID to text
    const unresolvedAdIds = new Set<string>();
    bodyInsights.forEach(i => { if (!i.assetText) unresolvedAdIds.add(i.adId); });
    titleInsights.forEach(i => { if (!i.assetText) unresolvedAdIds.add(i.adId); });

    // Step 4: Fetch asset feed specs to resolve asset IDs to text
    const assetFeeds = await getAssetFeedSpecs(accessToken, Array.from(unresolvedAdIds), signal);

    // Step 5: Build results with actual copy text
    const results: MetaTopPerformer[] = [];

    logger.debug('meta', 'Processing asset insights', { bodyCount: bodyInsights.length, titleCount: titleInsights.length, feedCount: assetFeeds.size });

    // Process body (primary text) insights
    bodyInsights.forEach(insight => {
        const feed = assetFeeds.get(insight.adId);
        const bodyText = insight.assetText || feed?.bodies.get(insight.assetId);

        // Debug: Log when we can't find a body text
        if (!bodyText && feed) {
            logger.debug('meta', `Could not resolve body asset ID`, { assetId: insight.assetId, availableKeys: Array.from(feed.bodies.keys()).slice(0, 5) });
        }

        if (bodyText) {
            results.push({
                adId: insight.adId,
                adName: insight.adName,
                campaignName: insight.campaignName,
                primaryText: bodyText,
                headline: null, // This is a body breakdown, no headline
                callToAction: null,
                destinationUrl: null,
                spend: insight.spend,
                impressions: insight.impressions,
                clicks: insight.clicks,
                ctr: insight.impressions > 0 ? (insight.clicks / insight.impressions) * 100 : 0,
                ...(insight.roas !== undefined && { roas: insight.roas }),
            });
        }
    });

    // Process title (headline) insights
    titleInsights.forEach(insight => {
        const feed = assetFeeds.get(insight.adId);
        const titleText = insight.assetText || feed?.titles.get(insight.assetId);

        // Debug: Log when we can't find a title text
        if (!titleText && feed) {
            logger.debug('meta', `Could not resolve title asset ID`, { assetId: insight.assetId, availableKeys: Array.from(feed.titles.keys()).slice(0, 5) });
        }

        if (titleText) {
            results.push({
                adId: insight.adId,
                adName: insight.adName,
                campaignName: insight.campaignName,
                primaryText: null, // This is a title breakdown, no primary text
                headline: titleText,
                callToAction: null,
                destinationUrl: null,
                spend: insight.spend,
                impressions: insight.impressions,
                clicks: insight.clicks,
                ctr: insight.impressions > 0 ? (insight.clicks / insight.impressions) * 100 : 0,
                ...(insight.roas !== undefined && { roas: insight.roas }),
            });
        }
    });

    logger.info('meta', `Resolved ${results.length} results from asset breakdowns`);

    // Step 6: If no asset breakdowns found AND no product filter was given, fall back to ad-level query.
    // A zero-match productFilter legitimately has 0 results and must not hammer Meta with 200 creative lookups.
    if (results.length === 0 && !filter) {
        logger.info('meta', 'Falling back to ad-level query — no asset breakdowns found');
        const insights = await getTopPerformingAds(accessToken, options, signal);
        const adIds = insights.map(i => i.adId);
        const creatives = await getAdCreatives(accessToken, adIds, signal);

        return insights.map(insight => {
            const creative = creatives.get(insight.adId);
            return {
                adId: insight.adId,
                adName: insight.adName,
                campaignName: insight.campaignName,
                primaryText: creative?.body || null,
                headline: creative?.title || null,
                callToAction: creative?.callToActionType || null,
                destinationUrl: creative?.linkUrl || null,
                spend: insight.spend,
                impressions: insight.impressions,
                clicks: insight.clicks,
                ctr: insight.ctr,
                roas: insight.roas,
            };
        });
    }

    // Sort by spend descending
    results.sort((a, b) => b.spend - a.spend);

    return results;
}

// ============================================================================
// PUBLISHING API FUNCTIONS (Phase 7: Meta Direct Publish)
// ============================================================================

/**
 * Get Facebook Pages accessible by the user
 * Required for publishing ads (ads must be associated with a Page)
 * Also fetches each Page's linked Instagram account. Its
 * instagram_business_account.id is the IG User ID that the Marketing API's
 * `instagram_user_id` expects (per Meta's instagram_actor_id → instagram_user_id
 * migration guide), so each Page keeps its own IG identity.
 */
export async function getPages(accessToken: string): Promise<MetaPage[]> {
    interface PageData {
        id: string;
        name: string;
        instagram_business_account?: { id: string };
    }

    interface PagesResponse {
        data: PageData[];
        paging?: { next?: string };
    }

    const pages: MetaPage[] = [];
    // NOTE: deliberately does NOT request access_token. Page tokens are
    // credentials and nothing consumes them — fetching them only risks leaking
    // them into the client (the connection metadata travels to the browser).
    let nextUrl: string | null = '/me/accounts?fields=id,name,instagram_business_account&limit=100';

    for (let page = 0; nextUrl && page < MAX_GRAPH_PAGES; page++) {
        const result: PagesResponse = await graphFetch<PagesResponse>(nextUrl, accessToken);

        pages.push(
            ...result.data.map((page: PageData) => ({
                id: page.id,
                name: page.name,
                ...(page.instagram_business_account?.id !== undefined && {
                    instagramAccountId: page.instagram_business_account.id,
                }),
            }))
        );

        nextUrl = result.paging?.next || null;
    }

    return pages;
}

/**
 * Get campaigns for an ad account
 * Used in Publish Wizard to select existing campaigns
 */
export async function getCampaigns(
    accessToken: string,
    adAccountId: string,
    statusFilter: ('ACTIVE' | 'PAUSED')[] = ['ACTIVE', 'PAUSED']
): Promise<MetaCampaign[]> {
    interface CampaignData {
        id: string;
        name: string;
        status: 'ACTIVE' | 'PAUSED' | 'DELETED' | 'ARCHIVED';
        objective: string;
        daily_budget?: string;
        lifetime_budget?: string;
        special_ad_categories?: string[];
    }

    interface CampaignsResponse {
        data: CampaignData[];
        paging?: { next?: string };
    }

    const campaigns: MetaCampaign[] = [];

    // Build filtering for status
    const filtering = JSON.stringify([
        { field: 'effective_status', operator: 'IN', value: statusFilter }
    ]);

    let nextUrl: string | null = `/${adAccountId}/campaigns?fields=id,name,status,objective,daily_budget,lifetime_budget,special_ad_categories&filtering=${encodeURIComponent(filtering)}&limit=100`;

    for (let page = 0; nextUrl && page < MAX_GRAPH_PAGES; page++) {
        const result: CampaignsResponse = await graphFetch<CampaignsResponse>(nextUrl, accessToken);

        campaigns.push(
            ...result.data.map((campaign: CampaignData) => ({
                id: campaign.id,
                name: campaign.name,
                status: campaign.status,
                objective: campaign.objective,
                dailyBudget: campaign.daily_budget ? parseInt(campaign.daily_budget) : undefined,
                lifetimeBudget: campaign.lifetime_budget ? parseInt(campaign.lifetime_budget) : undefined,
                // Meta may report "NONE" for an unrestricted campaign
                specialAdCategories: (campaign.special_ad_categories || []).filter(c => c !== 'NONE'),
            }))
        );

        nextUrl = result.paging?.next || null;
    }

    return campaigns;
}

/**
 * Get ad sets for a campaign
 * Used in Publish Wizard to select existing ad sets
 */
export async function getAdSets(
    accessToken: string,
    campaignId: string,
    statusFilter: ('ACTIVE' | 'PAUSED')[] = ['ACTIVE', 'PAUSED']
): Promise<MetaAdSet[]> {
    interface AdSetData {
        id: string;
        name: string;
        campaign_id: string;
        status: 'ACTIVE' | 'PAUSED' | 'DELETED' | 'ARCHIVED';
        daily_budget?: string;
        lifetime_budget?: string;
        optimization_goal?: string;
        billing_event?: string;
    }

    interface AdSetsResponse {
        data: AdSetData[];
        paging?: { next?: string };
    }

    const adSets: MetaAdSet[] = [];

    // Build filtering for status
    const filtering = JSON.stringify([
        { field: 'effective_status', operator: 'IN', value: statusFilter }
    ]);

    let nextUrl: string | null = `/${campaignId}/adsets?fields=id,name,campaign_id,status,daily_budget,lifetime_budget,optimization_goal,billing_event&filtering=${encodeURIComponent(filtering)}&limit=100`;

    for (let page = 0; nextUrl && page < MAX_GRAPH_PAGES; page++) {
        const result: AdSetsResponse = await graphFetch<AdSetsResponse>(nextUrl, accessToken);

        adSets.push(
            ...result.data.map((adSet: AdSetData) => ({
                id: adSet.id,
                name: adSet.name,
                campaignId: adSet.campaign_id,
                status: adSet.status,
                dailyBudget: adSet.daily_budget ? parseInt(adSet.daily_budget) : undefined,
                lifetimeBudget: adSet.lifetime_budget ? parseInt(adSet.lifetime_budget) : undefined,
                optimizationGoal: adSet.optimization_goal,
                billingEvent: adSet.billing_event,
            }))
        );

        nextUrl = result.paging?.next || null;
    }

    return adSets;
}
