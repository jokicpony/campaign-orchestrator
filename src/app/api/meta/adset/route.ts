/**
 * API Route: Create a new Meta Ad Set
 * Used by PublishWizard for "New Campaign" flow
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/server/verifyAuth';
import { isMetaId } from '@/lib/server/ids';
import { requireMetaToken } from '@/lib/server/metaAuth';
import { logger, serializeError, serializeMetaError } from '@/lib/logger';

import { GRAPH_API_BASE } from '@/lib/meta/constants';
import { DEFAULT_AGE_MIN, DEFAULT_TARGET_COUNTRIES } from '@/lib/config/deployment';

// Special ad categories under Meta's housing/employment/financial rules: no
// age or gender targeting, and (from Marketing API v26, applied to all
// versions Oct 27 2026) an explicit targeting_automation.advantage_audience.
// ISSUES_ELECTIONS_POLITICS is not restricted this way. CREDIT is the
// pre-2025 name for FINANCIAL_PRODUCTS_SERVICES, kept for older campaigns.
const RESTRICTED_TARGETING_CATEGORIES = new Set([
    'HOUSING',
    'EMPLOYMENT',
    'FINANCIAL_PRODUCTS_SERVICES',
    'CREDIT',
]);

/** Coerce an age to an integer within Meta's valid 13–65 targeting range. */
function clampAge(value: unknown, fallback: number): number {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n)) return fallback;
    return Math.min(65, Math.max(13, n));
}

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
            campaignId,
            name,
            dailyBudget, // In dollars — omitted when budgetLevel === 'campaign'
            optimizationGoal = 'OFFSITE_CONVERSIONS',
            billingEvent = 'IMPRESSIONS',
            countries = DEFAULT_TARGET_COUNTRIES,
            isASC = false,
            pixelId, // Required for conversion-optimized campaigns
            conversionEvent = 'PURCHASE',
            budgetLevel = 'adset', // 'campaign' = CBO (no budget here), 'adset' = budget here
            useIncrementalAttribution = false, // Incremental attribution optimization
            pageId, // Facebook Page ID — used as promoted_object for non-conversion objectives
            objective, // Campaign objective — determines promoted_object type
            startTime, // ISO 8601 scheduled start date for the ad set
            specialAdCategories = [], // Housing/Employment/Financial forbid age/gender targeting
            ageMin = DEFAULT_AGE_MIN, // Age floor (deployment default, see config/deployment.ts); omitted for housing/employment/financial categories
            ageMax = 65,
        } = body;

        // Validate required fields
        if (!adAccountId || !campaignId) {
            return NextResponse.json(
                { error: 'adAccountId and campaignId are required' },
                { status: 400 }
            );
        }
        if (!isMetaId(adAccountId) || !isMetaId(campaignId)) {
            return NextResponse.json({ error: 'Invalid adAccountId or campaignId' }, { status: 400 });
        }
        if (pixelId && !isMetaId(pixelId)) {
            return NextResponse.json({ error: 'Invalid pixelId' }, { status: 400 });
        }
        if (pageId && !isMetaId(pageId)) {
            return NextResponse.json({ error: 'Invalid pageId' }, { status: 400 });
        }

        if (typeof name !== 'string' || !name.trim()) {
            return NextResponse.json(
                { error: 'Ad Set name is required' },
                { status: 400 }
            );
        }

        // Validate pixelId for conversion optimization. OFFSITE_CONVERSIONS and
        // VALUE (ROAS) both require a pixel-based promoted_object.
        const needsPixel = optimizationGoal === 'OFFSITE_CONVERSIONS' || optimizationGoal === 'VALUE';
        if (needsPixel && !pixelId) {
            return NextResponse.json(
                { error: `pixelId is required for ${optimizationGoal} optimization` },
                { status: 400 }
            );
        }

        if (budgetLevel === 'adset' && dailyBudget !== undefined && dailyBudget !== null) {
            const budgetNum = Number(dailyBudget);
            if (!Number.isFinite(budgetNum) || budgetNum <= 0) {
                return NextResponse.json(
                    { error: 'dailyBudget must be a positive number' },
                    { status: 400 }
                );
            }
        }

        logger.info('adset', 'Creating ad set', { name, campaignId, dailyBudget, budgetLevel, optimizationGoal, pixelId, conversionEvent, startTime });

        // Build ad set payload
        const adSetPayload: Record<string, string> = {
            name: name.trim(),
            campaign_id: campaignId,
            billing_event: String(billingEvent),
            optimization_goal: String(optimizationGoal),
            status: 'PAUSED',
        };

        // Scheduled start time
        if (typeof startTime === 'string' && startTime) {
            adSetPayload.start_time = startTime;
        }

        // Only set budget on ad set when NOT using CBO
        if (budgetLevel === 'adset' && Number.isFinite(Number(dailyBudget)) && Number(dailyBudget) > 0) {
            const budgetInCents = Math.round(Number(dailyBudget) * 100);
            adSetPayload.daily_budget = budgetInCents.toString();
        }

        // Incremental attribution optimization — only valid for Sales campaigns
        if (useIncrementalAttribution && objective === 'OUTCOME_SALES') {
            adSetPayload.is_incremental_attribution_enabled = 'true';
        }

        // Attribution spec — required for non-sales objectives
        if (objective === 'OUTCOME_AWARENESS' || objective === 'OUTCOME_ENGAGEMENT') {
            adSetPayload.attribution_spec = JSON.stringify([{
                event_type: 'CLICK_THROUGH',
                window_days: 1,
            }]);
        }

        // Add promoted_object — type depends on campaign objective
        if (pixelId && needsPixel) {
            adSetPayload.promoted_object = JSON.stringify({
                pixel_id: pixelId,
                custom_event_type: conversionEvent || 'PURCHASE',
            });
        } else if (pageId && objective !== 'OUTCOME_SALES') {
            adSetPayload.promoted_object = JSON.stringify({
                page_id: pageId,
            });
        }

        // Targeting
        const hasRestrictedCategory = Array.isArray(specialAdCategories) &&
            specialAdCategories.some((c: string) => RESTRICTED_TARGETING_CATEGORIES.has(c));
        const safeCountries = Array.isArray(countries) && countries.length > 0 ? countries : DEFAULT_TARGET_COUNTRIES;
        const targeting: Record<string, unknown> = { geo_locations: { countries: safeCountries } };
        if (hasRestrictedCategory) {
            targeting.targeting_automation = { advantage_audience: 0 };
        } else {
            const floor = clampAge(ageMin, DEFAULT_AGE_MIN);
            targeting.age_min = floor;
            if (!isASC) targeting.age_max = Math.max(floor, clampAge(ageMax, 65));
        }
        adSetPayload.targeting = JSON.stringify(targeting);

        // Bid strategy: only set at ad set level when NOT using CBO
        if (budgetLevel === 'adset') {
            adSetPayload.bid_strategy = 'LOWEST_COST_WITHOUT_CAP';
        }

        const params = new URLSearchParams(adSetPayload);

        logger.debug('adset', 'API request', { url: `${GRAPH_API_BASE}/${adAccountId}/adsets`, payload: adSetPayload, isASC });

        const response = await fetch(
            `${GRAPH_API_BASE}/${adAccountId}/adsets`,
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                    Authorization: `Bearer ${accessToken}`,
                },
                body: params.toString(),
                signal: AbortSignal.timeout(30_000),
            }
        );

        const result = await response.json().catch(() => ({}));

        logger.debug('adset', 'API response', { status: response.status, result });

        if (!response.ok || result.error) {
            logger.error('adset', 'Creation failed', {
                status: response.status,
                metaError: serializeMetaError(result),
                payload: adSetPayload,
            });

            if (result.error?.code === 190 || result.error?.code === 102) {
                return NextResponse.json(
                    { error: 'Meta access token expired', code: 'TOKEN_EXPIRED' },
                    { status: 401 }
                );
            }

            return NextResponse.json(
                {
                    error: result.error?.message || `Failed to create ad set (${response.status})`,
                    errorType: result.error?.type,
                    errorCode: result.error?.code,
                    details: result.error,
                    fullResponse: result,
                },
                { status: 400 }
            );
        }

        logger.info('adset', 'Created successfully', { adSetId: result.id, name });

        return NextResponse.json({
            success: true,
            adSetId: result.id,
            name: name.trim(),
        });

    } catch (error) {
        logger.error('adset', 'Creation error', { error: serializeError(error) });
        return NextResponse.json(
            { error: 'Failed to create ad set' },
            { status: 500 }
        );
    }
}
