/**
 * API Route: Get pixels for an ad account
 * Used by PublishWizard to select a pixel for conversion campaigns
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/server/verifyAuth';
import { isMetaId } from '@/lib/server/ids';
import { requireMetaToken } from '@/lib/server/metaAuth';
import { metaErrorResponse, metaGraphRequest } from '@/lib/server/metaGraph';
import { logger, serializeError } from '@/lib/logger';

interface PixelData {
    id: string;
    name: string;
    is_unavailable?: boolean;
    last_fired_time?: string;
}

export async function POST(request: NextRequest) {
    const authed = await requireAuth(request);
    if (authed instanceof NextResponse) return authed;

    try {
        const accessToken = await requireMetaToken(authed.uid);
        if (accessToken instanceof NextResponse) return accessToken;

        const body = await request.json().catch(() => null);
        const adAccountId = body?.adAccountId;

        if (!isMetaId(adAccountId)) {
            logger.error('pixels', 'Missing or invalid ad account ID in request');
            return NextResponse.json({ error: 'Missing or invalid ad account ID' }, { status: 400 });
        }

        logger.info('pixels', 'Fetching pixels', {
            adAccountId,
            hasActPrefix: adAccountId.startsWith('act_'),
        });

        const { ok, status, data: result } = await metaGraphRequest<{ data?: PixelData[] }>(
            `/${adAccountId}/adspixels?fields=id,name,is_unavailable,last_fired_time`,
            accessToken,
            { timeoutMs: 20_000 }
        );

        if (!ok) {
            logger.error('pixels', 'Meta API rejected pixel request', {
                httpStatus: status,
                errorMessage: result.error?.message,
                errorType: result.error?.type,
                errorCode: result.error?.code,
                errorSubcode: result.error?.error_subcode,
                fbtraceId: result.error?.fbtrace_id,
                adAccountId,
            });
            return metaErrorResponse(result, status, `Failed to fetch pixels (${status})`, {
                defaultStatus: 400,
                includeFullResponse: false,
            });
        }

        const pixels = (result.data || [])
            .filter((p) => !p.is_unavailable)
            .map((p) => ({
                id: p.id,
                name: p.name,
                lastFiredTime: p.last_fired_time,
            }));

        logger.info('pixels', `Found ${pixels.length} available pixels`);

        return NextResponse.json({
            success: true,
            pixels,
            count: pixels.length,
        });
    } catch (error) {
        logger.error('pixels', 'Fetch error', { error: serializeError(error) });
        return NextResponse.json({ error: 'Failed to fetch pixels' }, { status: 500 });
    }
}
