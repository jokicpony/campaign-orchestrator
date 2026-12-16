/**
 * API Route: ask Meta once whether videos have finished processing.
 *
 * The wizard's batch checker (`src/lib/meta/videoChecker.ts`) calls this for
 * one video per tick and does the waiting itself, so a batch's wait costs
 * about one Graph call per tick plus one per video. Until Dec 2026 this route
 * polled each video for up to 4 minutes, and the wizard waited on every
 * video at once: a 10-video Multi-Media ad spent about 100 calls waiting,
 * enough to trip Meta's Ads Management limit (code 17) on the Development
 * tier. A ready video comes back with its thumbnail, which the wizard sends
 * on to the publish route so it doesn't read the video again.
 */
import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { requireAuth } from '@/lib/server/verifyAuth';
import { requireMetaToken } from '@/lib/server/metaAuth';
import { isMetaId } from '@/lib/server/ids';
import { MetaGraphError } from '@/lib/meta/client';
import { checkVideoOnce } from '@/lib/server/metaVideo';
import { logger, serializeError } from '@/lib/logger';
import { withMetaUsage } from '@/lib/server/metaUsage';

// Two Graph calls at most per video (status, thumbnails), 30 s each
export const maxDuration = 90;

const MAX_VIDEOS = 10;

export const POST = withMetaUsage(async (request: NextRequest) => {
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
            (videoIds as string[]).map(async id => ({ id, ...(await checkVideoOnce(accessToken, id, sid, request.signal)) }))
        );
        return NextResponse.json({ videos: results.map(({ id, status, thumbnailUrl }) => ({ id, status, thumbnailUrl })) });
    } catch (error) {
        // The wizard stopped or closed: nobody is listening, so stop quietly
        if (request.signal.aborted) {
            return NextResponse.json({ error: 'Stopped', sid }, { status: 499 });
        }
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
});
