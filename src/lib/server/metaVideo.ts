import { GRAPH_API_BASE } from '@/lib/meta/constants';
import { MetaGraphError } from '@/lib/meta/client';
import { logger, serializeError } from '@/lib/logger';

// Large videos (50 MB+) can take Meta several minutes to process. Wait up to
// 4 minutes per request, leaving room under the routes' maxDuration; the
// wizard asks again (same video ids, no re-upload) if that runs out.
export const VIDEO_WAIT_MS = 240_000;
export const VIDEO_WAIT_SECONDS = VIDEO_WAIT_MS / 1000;

/**
 * 5 s between the first polls, easing to 15 s for long waits. Every poll is
 * a Graph call that counts toward Meta's per-user request limit (code 17),
 * so a long wait should be a handful of calls, not dozens.
 */
const pollDelay = (attempt: number) => Math.min(5000 + (attempt - 1) * 2000, 15_000);

export type VideoReadiness = { status: 'ready' | 'error' | 'timeout'; thumbnailUrl: string | null };

/**
 * Poll a video until Meta finishes processing it. Videos must be 'ready'
 * before an ad can use them. Returns the video's thumbnail when available
 * (every video in an asset_feed_spec or carousel card needs one).
 *
 * A Graph error (a rate limit, an id the token can't see) throws a
 * MetaGraphError at once: polling through it only spends more of the limit.
 */
export async function waitForVideoReady(
    accessToken: string,
    videoId: string,
    sid: string
): Promise<VideoReadiness> {
    const deadline = Date.now() + VIDEO_WAIT_MS;
    for (let attempt = 1; ; attempt++) {
        const statusRes = await fetch(
            `${GRAPH_API_BASE}/${videoId}?fields=status,picture`,
            {
                headers: { Authorization: `Bearer ${accessToken}` },
                signal: AbortSignal.timeout(30_000),
            }
        );
        const statusData = await statusRes.json().catch(() => null);
        if (!statusData) {
            throw new MetaGraphError(`Meta returned non-JSON status (${statusRes.status})`, statusRes.status);
        }
        if (statusData.error) {
            logger.error('publish', 'Video status check failed', { sid, videoId, error: statusData.error });
            throw new MetaGraphError(
                statusData.error.message || 'Video status check failed',
                statusData.error.code,
                statusData.error.error_subcode,
            );
        }
        const videoStatus = statusData.status?.video_status;

        logger.debug('publish', `Video status poll ${attempt}`, { sid, videoId, videoStatus });

        if (videoStatus === 'ready') {
            // Prefer the full-size preferred thumbnail: the video's `picture`
            // field is a 160×160 preview (seen in the Oct 2026 probe) and would
            // become the ad's lead-image when a video is the primary media
            let thumbnailUrl: string | null = null;
            try {
                const thumbRes = await fetch(
                    `${GRAPH_API_BASE}/${videoId}/thumbnails?fields=id,is_preferred,uri`,
                    {
                        headers: { Authorization: `Bearer ${accessToken}` },
                        signal: AbortSignal.timeout(30_000),
                    }
                );
                const thumbData = await thumbRes.json().catch(() => null);
                if (thumbData?.error) {
                    throw new MetaGraphError(
                        thumbData.error.message || 'Video thumbnail lookup failed',
                        thumbData.error.code,
                        thumbData.error.error_subcode,
                    );
                }
                if (Array.isArray(thumbData?.data) && thumbData.data.length > 0) {
                    const thumbs = thumbData.data as Array<{ is_preferred?: boolean; uri: string }>;
                    thumbnailUrl = (thumbs.find((t) => t.is_preferred) || thumbs[0]).uri;
                }
            } catch (e) {
                if (e instanceof MetaGraphError) throw e;
                logger.warn('publish', 'Thumbnail lookup failed (falling back to picture)', { sid, videoId, error: serializeError(e) });
            }
            const resolvedThumb = thumbnailUrl || statusData.picture || null;
            if (resolvedThumb) {
                return { status: 'ready', thumbnailUrl: resolvedThumb };
            }
            // Meta occasionally flips video_status to 'ready' a few seconds
            // before thumbnails materialize — wait one poll interval if room remains.
            const delay = pollDelay(attempt);
            if (Date.now() + delay > deadline) {
                return { status: 'ready', thumbnailUrl: null };
            }
            await new Promise(resolve => setTimeout(resolve, delay));
            continue;
        }

        if (videoStatus === 'error' || videoStatus === 'expired') {
            logger.error('publish', 'Video processing failed on Meta servers', { sid, videoId, status: statusData.status });
            return { status: 'error', thumbnailUrl: null };
        }

        const delay = pollDelay(attempt);
        if (Date.now() + delay > deadline) return { status: 'timeout', thumbnailUrl: null };
        await new Promise(resolve => setTimeout(resolve, delay));
    }
}
