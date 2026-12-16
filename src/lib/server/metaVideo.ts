import { GRAPH_API_BASE } from '@/lib/meta/constants';
import { MetaGraphError } from '@/lib/meta/client';
import { logger } from '@/lib/logger';
import { noteMetaUsage } from './metaUsage';

// Large videos (50 MB+) can take Meta several minutes to process. The
// publish route's own wait (used only for a video the wizard didn't confirm)
// stops after 4 minutes, leaving room under the route's maxDuration.
export const VIDEO_WAIT_MS = 240_000;
export const VIDEO_WAIT_SECONDS = VIDEO_WAIT_MS / 1000;

/**
 * 5 s between the first polls, easing to 15 s for long waits. Every poll is
 * a Graph call that counts toward Meta's rate limits (code 17), so a long
 * wait should be a handful of calls, not dozens.
 */
const pollDelay = (attempt: number) => Math.min(5000 + (attempt - 1) * 2000, 15_000);

/** Wait, but wake at once (and throw) when the signal aborts. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason);
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            reject(signal!.reason);
        };
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

export type VideoCheckResult = { status: 'ready' | 'processing' | 'error'; thumbnailUrl: string | null };
export type VideoReadiness = { status: 'ready' | 'error' | 'timeout'; thumbnailUrl: string | null };

/**
 * Ask Meta once whether a video has finished processing: one Graph call
 * returning both status and thumbnails via field expansion. Videos must be
 * 'ready' before an ad can use them, and every video in an asset_feed_spec
 * or carousel card needs a thumbnail.
 *
 * A Graph error (a rate limit, an id the token can't see) throws a
 * MetaGraphError: checking through it only spends more of the limit.
 */
export async function checkVideoOnce(
    accessToken: string,
    videoId: string,
    sid: string,
    signal?: AbortSignal,
): Promise<VideoCheckResult> {
    const callSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000);
    const statusRes = await fetch(
        `${GRAPH_API_BASE}/${videoId}?fields=status,picture,thumbnails{id,is_preferred,uri}`,
        {
            headers: { Authorization: `Bearer ${accessToken}` },
            signal: callSignal,
        }
    );
    const statusData = await statusRes.json().catch(() => null);
    noteMetaUsage(statusRes, 'video status', !statusRes.ok || !!statusData?.error);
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
    logger.info('publish', 'Video status check', { sid, videoId, videoStatus });

    if (videoStatus === 'error' || videoStatus === 'expired') {
        logger.error('publish', 'Video processing failed on Meta servers', { sid, videoId, status: statusData.status });
        return { status: 'error', thumbnailUrl: null };
    }
    if (videoStatus !== 'ready') return { status: 'processing', thumbnailUrl: null };

    // Prefer the full-size preferred thumbnail: the video's `picture` field
    // is a 160×160 preview (seen in the Oct 2026 probe) and would become the
    // ad's lead image when a video is the primary media
    const thumbs = Array.isArray(statusData.thumbnails?.data)
        ? (statusData.thumbnails.data as Array<{ is_preferred?: boolean; uri?: string }>)
        : [];
    const preferredThumb = thumbs.find((t) => t.is_preferred)?.uri || thumbs[0]?.uri || null;
    // Meta occasionally flips video_status to 'ready' a few seconds before
    // thumbnails materialize; a null thumbnail here means "ask again shortly"
    return { status: 'ready', thumbnailUrl: preferredThumb || statusData.picture || null };
}

/**
 * Poll a video until Meta finishes processing it, for up to 4 minutes. The
 * publish route uses this only for a video the wizard didn't confirm; the
 * wizard's batch checker (`videoChecker.ts`) does the waiting.
 */
export async function waitForVideoReady(
    accessToken: string,
    videoId: string,
    sid: string,
    /** The caller's request signal: stop polling once the caller gives up. */
    signal?: AbortSignal,
): Promise<VideoReadiness> {
    const deadline = Date.now() + VIDEO_WAIT_MS;
    for (let attempt = 1; ; attempt++) {
        signal?.throwIfAborted();
        const result = await checkVideoOnce(accessToken, videoId, sid, signal);
        if (result.status === 'error') return { status: 'error', thumbnailUrl: null };
        if (result.status === 'ready' && result.thumbnailUrl) return { status: 'ready', thumbnailUrl: result.thumbnailUrl };

        const delay = pollDelay(attempt);
        if (Date.now() + delay > deadline) {
            return result.status === 'ready'
                ? { status: 'ready', thumbnailUrl: null }
                : { status: 'timeout', thumbnailUrl: null };
        }
        await sleep(delay, signal);
    }
}
