import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/server/verifyAuth';
import { isMetaId } from '@/lib/server/ids';
import { requireMetaToken } from '@/lib/server/metaAuth';
import { getTopPerformers, isMetaTokenError, MetaGraphError } from '@/lib/meta/client';
import { isMetaRateLimit, looksRateLimited } from '@/lib/meta/rateLimit';
import { logger, serializeError } from '@/lib/logger';
import { MetaDatePreset } from '@/lib/meta/types';

const ALLOWED_DATE_PRESETS = new Set<MetaDatePreset>([
    'today', 'yesterday', 'this_month', 'last_month', 'this_quarter', 'lifetime',
    'last_3d', 'last_7d', 'last_14d', 'last_28d', 'last_30d', 'last_90d',
    'last_week_mon_sun', 'last_week_sun_sat', 'last_quarter', 'last_year',
    'this_week_mon_today', 'this_week_sun_today', 'this_year',
]);

export const maxDuration = 60;

/**
 * POST /api/meta/top-performers
 *
 * Fetches top performing ads by spend from Meta Ads Manager.
 * Meta token is read server-side via requireMetaToken(authed.uid).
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
        const { adAccountId, datePreset, limit } = body;
        const productFilter = typeof body.productFilter === 'string' ? body.productFilter.trim().slice(0, 100) : undefined;

        if (!isMetaId(adAccountId)) {
            return NextResponse.json(
                { error: 'Missing or invalid ad account ID' },
                { status: 400 }
            );
        }

        const safePreset: MetaDatePreset = ALLOWED_DATE_PRESETS.has(datePreset) ? datePreset : 'last_90d';
        const rawLimit = Number(limit ?? 50);
        const safeLimit = Number.isFinite(rawLimit) ? Math.min(500, Math.max(1, Math.round(rawLimit))) : 50;

        const topPerformers = await getTopPerformers(accessToken, {
            adAccountId,
            datePreset: safePreset,
            limit: safeLimit,
            sortBy: 'spend',
            productFilter: productFilter || undefined,
        }, request.signal);

        return NextResponse.json({
            success: true,
            data: topPerformers,
            count: topPerformers.length,
        });

    } catch (error) {
        logger.error('meta', 'Top performers fetch error', { error: serializeError(error) });

        if (isMetaTokenError(error)) {
            return NextResponse.json(
                { error: 'Meta token expired. Please reconnect your account.', code: 'TOKEN_EXPIRED' },
                { status: 401 }
            );
        }

        // A rate limit clears by waiting; say so instead of a generic failure.
        if (error instanceof MetaGraphError && (isMetaRateLimit(error.code) || looksRateLimited(error.message))) {
            return NextResponse.json(
                { error: "Meta's request limit was hit. Wait 10–15 minutes, then try again." },
                { status: 429 }
            );
        }

        return NextResponse.json(
            { error: 'Failed to fetch top performers from Meta' },
            { status: 500 }
        );
    }
}
