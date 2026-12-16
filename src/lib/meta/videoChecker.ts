/**
 * One video checker per publish batch.
 *
 * Meta processes a batch's videos side by side, so once the slowest of them
 * is ready the rest usually are too. Checking every video on its own loop
 * spent one Graph call per video per poll: a 10-video Multi-Media ad used
 * about 100 calls waiting, enough on its own to trip Meta's Ads Management
 * limit (code 17) on the Development tier. This checker asks about one video
 * per tick, rotating through the ones still processing, and when one is
 * ready it goes straight on to the next. A wait costs about one call per
 * tick plus one per video.
 *
 * No runtime imports, so the offline tests can load it.
 */

/** What one check of one video found. */
export type VideoCheck =
    | { status: 'ready'; thumbnailUrl: string | null }
    | { status: 'processing' }
    /** Meta says processing failed: the video must be uploaded again. */
    | { status: 'error' }
    /** The check itself failed (a rate limit, a network error). */
    | { status: 'failed'; data: unknown; rateLimited?: boolean };

export type VideoReadiness =
    | { ok: true; thumbnailUrl: string | null }
    | { ok: false; permanent?: boolean; stopped?: boolean; timedOut?: boolean; data: unknown };

export interface VideoCheckerOptions {
    /** Ask once whether a video is ready. A throw counts as a failed check. */
    check: (videoId: string) => Promise<VideoCheck>;
    /** Wait between ticks; should end early when the batch is stopped. */
    wait: (ms: number) => Promise<void>;
    /** Why the batch is ending, if it is: the checker then answers every waiting video. */
    stopReason: () => 'stopped' | 'rate-limited' | null;
    now?: () => number;
    /** Time between checks while every video left is still processing. */
    tickMs?: number;
    /** How long one video may take before it counts as timed out. */
    limitMs?: number;
}

export const VIDEO_TICK_MS = 10_000;
// About what the old per-video wait allowed (3 waits of 4 minutes); a 60 s
// wait failed on the first video over 50 MB (Nov 2026).
export const VIDEO_LIMIT_MS = 12 * 60_000;

export function createVideoChecker(opts: VideoCheckerOptions) {
    const now = opts.now ?? Date.now;
    const tickMs = opts.tickMs ?? VIDEO_TICK_MS;
    const limitMs = opts.limitMs ?? VIDEO_LIMIT_MS;

    const known = new Map<string, Promise<VideoReadiness>>();
    const pending = new Map<string, { since: number; resolve: (r: VideoReadiness) => void }>();
    let order: string[] = [];
    let running = false;

    const settle = (videoId: string, result: VideoReadiness) => {
        const entry = pending.get(videoId);
        if (!entry) return;
        pending.delete(videoId);
        order = order.filter(id => id !== videoId);
        entry.resolve(result);
    };

    const settleAll = (result: VideoReadiness) => {
        for (const videoId of [...pending.keys()]) settle(videoId, result);
    };

    /** Answers every waiting video and returns true when the batch is ending. */
    const ending = (): boolean => {
        const reason = opts.stopReason();
        if (!reason) return false;
        settleAll(reason === 'stopped'
            ? { ok: false, stopped: true, data: { error: 'Stopped' } }
            : { ok: false, data: { error: 'Meta request limit' } });
        return true;
    };

    const loop = async () => {
        while (pending.size > 0) {
            // Check from the front: settle what's done and keep going; the
            // first video still processing goes to the back and ends the sweep.
            while (order.length > 0) {
                if (ending()) return;
                const videoId = order[0];
                const since = pending.get(videoId)!.since;
                let result: VideoCheck;
                try {
                    result = await opts.check(videoId);
                } catch (err) {
                    result = { status: 'failed', data: { error: err instanceof Error ? err.message : 'Video check failed' } };
                }
                if (ending()) return;
                const overLimit = now() - since >= limitMs;

                if (result.status === 'ready' && (result.thumbnailUrl || overLimit)) {
                    settle(videoId, { ok: true, thumbnailUrl: result.thumbnailUrl });
                    continue;
                }
                if (result.status === 'error') {
                    settle(videoId, { ok: false, permanent: true, data: { error: 'Video failed processing on Meta' } });
                    continue;
                }
                if (result.status === 'failed') {
                    if (result.rateLimited) {
                        settleAll({ ok: false, data: result.data });
                        return;
                    }
                    settle(videoId, { ok: false, data: result.data });
                    continue;
                }
                // Still processing (or ready a moment before its thumbnail)
                if (overLimit) {
                    settle(videoId, { ok: false, timedOut: true, data: { error: 'Video is still processing on Meta' } });
                    continue;
                }
                order.push(order.shift()!);
                break;
            }
            if (pending.size === 0) break;
            await opts.wait(tickMs);
        }
    };

    const kick = () => {
        if (running) return;
        running = true;
        // A video registered while the loop was finishing starts it again
        void loop().finally(() => {
            running = false;
            if (pending.size > 0) kick();
        });
    };

    /** Resolves once Meta has finished (or failed) processing the video. Asked again, the same answer. */
    const ready = (videoId: string): Promise<VideoReadiness> => {
        const existing = known.get(videoId);
        if (existing) return existing;
        const promise = new Promise<VideoReadiness>(resolve => {
            pending.set(videoId, { since: now(), resolve });
            order.push(videoId);
        });
        known.set(videoId, promise);
        // A check that failed for a passing reason may be tried again by a
        // later ad; a timeout, a failed video or a rate limit stays answered.
        void promise.then(r => {
            if (!r.ok && !r.permanent && !r.timedOut && !r.stopped && opts.stopReason() === null) {
                known.delete(videoId);
            }
        });
        kick();
        return promise;
    };

    return { ready };
}
