/**
 * API Route: Create a new Meta Campaign
 * Used by PublishWizard for "New Campaign" flow
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/server/verifyAuth';
import { isMetaId } from '@/lib/server/ids';
import { requireMetaToken } from '@/lib/server/metaAuth';
import { logger, serializeError, serializeMetaError } from '@/lib/logger';

import { GRAPH_API_BASE } from '@/lib/meta/constants';
import { DEFAULT_TARGET_COUNTRIES } from '@/lib/config/deployment';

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
            name,
            objective = 'OUTCOME_SALES',
            specialAdCategories = [],
            campaignType = 'STANDARD', // 'ASC' or 'STANDARD'
            budgetLevel = 'adset', // 'campaign' = CBO, 'adset' = ad set level
            dailyBudget, // In dollars, required when budgetLevel === 'campaign'
        } = body;

        // Validate required fields
        if (!isMetaId(adAccountId)) {
            return NextResponse.json(
                { error: 'A valid adAccountId is required' },
                { status: 400 }
            );
        }

        if (typeof name !== 'string' || !name.trim()) {
            return NextResponse.json(
                { error: 'Campaign name is required' },
                { status: 400 }
            );
        }

        if (budgetLevel === 'campaign') {
            const budgetNum = Number(dailyBudget);
            if (!Number.isFinite(budgetNum) || budgetNum <= 0) {
                return NextResponse.json(
                    { error: 'A positive dailyBudget is required for Campaign Budget Optimization (CBO)' },
                    { status: 400 }
                );
            }
        }

        const safeCategories = Array.isArray(specialAdCategories)
            ? specialAdCategories.filter((c): c is string => typeof c === 'string' && c !== 'NONE')
            : [];

        logger.info('campaign', 'Creating campaign', { name, objective, campaignType, budgetLevel, dailyBudget, adAccountId });

        // ASC note: we intentionally do NOT set `smart_promotion_type`.
        // See docs/META_API.md.
        const campaignPayload: Record<string, string> = {
            name: name.trim(),
            objective: campaignType === 'ASC' ? 'OUTCOME_SALES' : String(objective),
            status: 'PAUSED',
            buying_type: 'AUCTION',
        };

        if (budgetLevel === 'campaign') {
            campaignPayload.daily_budget = Math.round(Number(dailyBudget) * 100).toString();
            campaignPayload.bid_strategy = 'LOWEST_COST_WITHOUT_CAP';
        } else {
            // Non-CBO: Meta requires this field explicitly when not using campaign budget
            campaignPayload.is_adset_budget_sharing_enabled = 'false';
        }

        if (safeCategories.length > 0) {
            campaignPayload.special_ad_categories = JSON.stringify(safeCategories);
            campaignPayload.special_ad_category_country = JSON.stringify(DEFAULT_TARGET_COUNTRIES);
        } else {
            campaignPayload.special_ad_categories = JSON.stringify([]);
        }

        const params = new URLSearchParams(campaignPayload);
        const requestUrl = `${GRAPH_API_BASE}/${adAccountId}/campaigns`;
        logger.debug('campaign', 'API request', { url: requestUrl, payload: campaignPayload });

        const response = await fetch(
            requestUrl,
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
        logger.debug('campaign', 'API response', { status: response.status, result });

        if (!response.ok || result.error) {
            logger.error('campaign', 'Creation failed', {
                status: response.status,
                metaError: serializeMetaError(result),
                payload: campaignPayload,
            });

            if (result.error?.code === 190 || result.error?.code === 102) {
                return NextResponse.json(
                    { error: 'Meta access token expired', code: 'TOKEN_EXPIRED' },
                    { status: 401 }
                );
            }

            return NextResponse.json(
                {
                    error: result.error?.message || `Failed to create campaign (${response.status})`,
                    errorType: result.error?.type,
                    errorCode: result.error?.code,
                    details: result.error,
                    fullResponse: result,
                },
                { status: 400 }
            );
        }

        logger.info('campaign', 'Created successfully', { campaignId: result.id, name });

        return NextResponse.json({
            success: true,
            campaignId: result.id,
            name: name.trim(),
        });

    } catch (error) {
        logger.error('campaign', 'Creation error', { error: serializeError(error) });
        return NextResponse.json(
            { error: 'Failed to create campaign' },
            { status: 500 }
        );
    }
}
