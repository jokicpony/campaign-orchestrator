/**
 * Pacing for Meta's Ads Management limit, in the browser, for one publish
 * batch.
 *
 * The app stays on Meta's Development tier (an internal tool): each ad
 * account allows the app 60 points per 5 minutes (a read is 1, a write 3),
 * and going over blocks it for 5 minutes (code 17), which stops the batch.
 * Our Meta routes pass Meta's own usage reading back in an `x-meta-usage`
 * header; the pacer reads it from every response and, before each new call:
 *
 * - above SERIAL_PCT, lets only one Meta call run at a time, so each answer
 *   updates the reading before the next call goes out (no blind bursts);
 * - above PACE_PCT, waits for the score to drain before starting the call.
 *
 * Calls still running count toward the estimate (their points, at the
 * account's cap), since Meta's reading doesn't include them yet.
 *
 * No runtime imports, so the offline tests can load it.
 */

export const PACE_PCT = 75;
export const SERIAL_PCT = 50;
/** Meta's score drains over 5 minutes; assumed linear between readings. */
export const SCORE_DRAIN_MS = 300_000;
const MAX_WAIT_MS = 30_000;

/** Points each tier allows per ad account per 5 minutes. */
const TIER_CAP: Record<string, number> = {
    development_access: 60,
    standard_access: 9000,
};
const DEFAULT_CAP = 60;

/** What our routes send back in `x-meta-usage`. */
export interface MetaUsageReading {
    pct: number;
    tier?: string;
    regainMinutes?: number;
}

/** Points a call costs: a read is 1, a write 3. */
export const META_CALL_POINTS = {
    upload: 3,
    /** Videos may use chunked resumable upload; conservative estimate until Meta reports real usage. */
    videoUpload: 6,
    /** Single Graph call with expanded thumbnails{id,is_preferred,uri}. */
    videoCheck: 1,
    createAd: 6,
    createCampaignOrAdSet: 3,
} as const;

export function parseUsageHeader(value: string | null): MetaUsageReading | null {
    if (!value) return null;
    try {
        const parsed = JSON.parse(value) as Partial<MetaUsageReading>;
        const pct = typeof parsed.pct === 'number' && Number.isFinite(parsed.pct) ? parsed.pct : null;
        if (pct === null) return null;
        return {
            pct,
            ...(typeof parsed.tier === 'string' && { tier: parsed.tier }),
            ...(typeof parsed.regainMinutes === 'number' && { regainMinutes: parsed.regainMinutes }),
        };
    } catch {
        return null;
    }
}

export interface TimedMetaUsage {
    reading: MetaUsageReading;
    at: number;
}

// Shared across wizard batches & picker calls in the same browser session so
// back-to-back publishes never start blind at 0% utilization.
let lastRecordedUsage: TimedMetaUsage | null = null;

export function rememberMetaUsage(reading: MetaUsageReading | null, at = Date.now()): void {
    if (!reading) return;
    lastRecordedUsage = { reading, at };
}

export function noteUsageFromResponse(res: Response, at = Date.now()): MetaUsageReading | null {
    const reading = parseUsageHeader(res.headers.get('x-meta-usage'));
    if (reading) rememberMetaUsage(reading, at);
    return reading;
}

export function getRememberedMetaUsage(): TimedMetaUsage | null {
    return lastRecordedUsage;
}

export interface MetaPacerOptions {
    /** Ends every wait at once (Stop, close, a rate limit). */
    stopped: () => boolean;
    /** Wait up to `ms`; may end early (Stop). */
    wait: (ms: number) => Promise<void>;
    /** The usage the batch is waiting on, or null when it carries on. */
    onPacing?: (pct: number | null) => void;
    /** The JSON a call answers with when the batch ended while it waited, instead of running. */
    stoppedBody: () => Record<string, unknown>;
    /** Optional initial usage reading from a prior call/batch so the pacer doesn't start blind. */
    initialUsage?: TimedMetaUsage | null;
    now?: () => number;
}

export function createMetaPacer(opts: MetaPacerOptions) {
    const now = opts.now ?? Date.now;
    let readingPct = opts.initialUsage?.reading.pct ?? 0;
    let readingAt = opts.initialUsage?.at ?? 0;
    let cap = (opts.initialUsage?.reading.tier && TIER_CAP[opts.initialUsage.reading.tier]) || DEFAULT_CAP;
    let inFlightPoints = 0;
    let inFlight = 0;
    let finished: Array<() => void> = [];

    /** Meta's last reading, drained since, plus what's running now. */
    const estimate = (): number => {
        const drained = readingPct * Math.max(0, 1 - (now() - readingAt) / SCORE_DRAIN_MS);
        return drained + (inFlightPoints / cap) * 100;
    };

    const note = (reading: MetaUsageReading | null, at = now()) => {
        if (!reading) return;
        readingPct = reading.pct;
        readingAt = at;
        if (reading.tier && TIER_CAP[reading.tier]) cap = TIER_CAP[reading.tier];
        rememberMetaUsage(reading, at);
    };

    /** Resolves when a running call finishes, or after `ms`. */
    const nextFinish = (ms: number) => Promise.race([
        new Promise<void>(resolve => { finished.push(resolve); }),
        opts.wait(ms),
    ]);

    /** Waits for room, then takes a slot for the call; false when the batch ended instead. */
    const gate = async (points: number): Promise<boolean> => {
        let paced = false;
        try {
            while (!opts.stopped()) {
                const est = estimate();
                const cost = (points / cap) * 100;
                if (est + cost > PACE_PCT && est > 0) {
                    paced = true;
                    opts.onPacing?.(Math.round(est));
                    if (inFlight > 0) {
                        await nextFinish(MAX_WAIT_MS);
                    } else {
                        // Until the drained reading leaves room for this call
                        const target = Math.max(0, PACE_PCT - cost);
                        const drainMs = readingPct > 0
                            ? SCORE_DRAIN_MS * (1 - target / readingPct) - (now() - readingAt)
                            : MAX_WAIT_MS;
                        await opts.wait(Math.min(MAX_WAIT_MS, Math.max(1000, drainMs)));
                    }
                    continue;
                }
                if (est >= SERIAL_PCT && inFlight > 0) {
                    await nextFinish(MAX_WAIT_MS);
                    continue;
                }
                // Take the slot in the same step as the check, so calls
                // starting together see each other
                inFlight += 1;
                inFlightPoints += points;
                return true;
            }
            return false;
        } finally {
            if (paced) opts.onPacing?.(null);
        }
    };

    /**
     * Run one call to our Meta routes once the pacer allows it, and read the
     * usage it reports. Returns the call's response unchanged, or, when the
     * batch ended (Stop, a rate limit) before the call could start, a 499
     * answer with `stoppedBody()` and no call.
     */
    const run = async (points: number, call: () => Promise<Response>): Promise<Response> => {
        if (!(await gate(points))) {
            return new Response(JSON.stringify(opts.stoppedBody()), {
                status: 499,
                headers: { 'Content-Type': 'application/json' },
            });
        }
        try {
            const res = await call();
            const reading = parseUsageHeader(res.headers.get('x-meta-usage'));
            if (reading) {
                note(reading);
            } else {
                // No reading (e.g. the transcode function did the Meta calls):
                // count the call ourselves until Meta says otherwise
                const drained = readingPct * Math.max(0, 1 - (now() - readingAt) / SCORE_DRAIN_MS);
                readingPct = drained + (points / cap) * 100;
                readingAt = now();
            }
            return res;
        } finally {
            inFlight -= 1;
            inFlightPoints -= points;
            const waiting = finished;
            finished = [];
            waiting.forEach(resolve => resolve());
        }
    };

    return { run, note, estimate };
}
