/**
 * Meta's rate-limit errors. Code 17 is the per-user limit ("User request
 * limit reached"), 4 the app's, 32 a Page's, 613 a per-call limit, and
 * 80000–80014 the per-ad-account business-use-case limits (80004 is ads
 * management). All of them clear by waiting, and retrying sooner keeps the
 * window full, so a batch stops starting new ads when it sees one.
 */
export function isMetaRateLimit(code: unknown): boolean {
    const n = typeof code === 'string' ? Number(code) : code;
    if (typeof n !== 'number' || !Number.isFinite(n)) return false;
    return n === 4 || n === 17 || n === 32 || n === 613 || (n >= 80000 && n <= 80014);
}

/** Message text fallback for routes that only pass Meta's message along. */
export function looksRateLimited(message: unknown): boolean {
    return typeof message === 'string' && /request limit|too many calls|rate limit/i.test(message);
}

export const RATE_LIMIT_ADVICE =
    "Meta's request limit was hit, so the rest of the batch wasn't started. Wait 10–15 minutes, then publish again (ads already published are skipped).";
