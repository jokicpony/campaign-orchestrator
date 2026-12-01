/**
 * API Route: wait for Meta to finish processing videos.
 *
 * The wizard calls this once per video per batch, before publishing the ads
 * that use it, so ten ads on one video wait on one poll loop instead of ten
 * (each poll counts toward Meta's per-user request limit). The publish route
 * still checks each video, but by then one call finds it ready.
 */
import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { requireAuth } from '@/lib/server/verifyAuth';
import { requireMetaToken } from '@/lib/server/metaAuth';
import { isMetaId } from '@/lib/server/ids';
import { MetaGraphError } from '@/lib/meta/client';
import { waitForVideoReady } from '@/lib/server/metaVideo';
import { logger, serializeError } from '@/lib/logger';

// Polls for up to 4 minutes (VIDEO_WAIT_MS); needs Vercel Pro, like publish
export const maxDuration = 300;

const MAX_VIDEOS = 10;

export async function POST(request: NextRequest) {
    const authed = await requireAuth(request);
    if (authed instanceof NextResponse) return authed;

    const sid = crypto.randomBytes(4).toString('hex');
    try {
        const accessToken = await requireMetaToken(authed.uid);
        if (accessToken instanceof NextResponse) return accessToken;

        const body = await request.json().catch(() => null);
        const videoIds: unknown = body?.videoIds;
        if (!Array.isArray(videoIds) || videoIds.length === 0 || videoIds.length > MAX_VIDEOS || !videoIds.every(isMetaId)) {
            return NextResponse.json({ error: `videoIds must be 1–${MAX_VIDEOS} Meta ids` }, { status: 400 });
        }

        const results = await Promise.all(
            (videoIds as string[]).map(async id => ({ id, ...(await waitForVideoReady(accessToken, id, sid)) }))
        );
        return NextResponse.json({ videos: results.map(({ id, status }) => ({ id, status })) });
    } catch (error) {
        if (error instanceof MetaGraphError) {
            // Same envelope shape as the publish route (classifyPublishError)
            return NextResponse.json(
                {
                    error: error.message,
                    errorCode: error.code,
                    details: { message: error.message, code: error.code, error_subcode: error.subcode },
                    sid,
                },
                { status: 400 }
            );
        }
        logger.error('publish', 'Video readiness check failed', { sid, error: serializeError(error) });
        return NextResponse.json({ error: 'Video readiness check failed', sid }, { status: 500 });
    }
}
