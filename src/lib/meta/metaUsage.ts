/**
 * Meta's rate-limit usage headers, read from any Graph response.
 *
 * - `x-ad-account-usage`: the app's Ads Management score on one ad account
 *   (`acc_id_util_pct`), seconds until it resets, and the app's Marketing API
 *   access tier. On the Development tier the cap is 60 points per 5 minutes
 *   (a read is 1, a write 3) and hitting it blocks the app on that account
 *   for 5 minutes: code 17, subcode 2446079.
 * - `x-business-use-case-usage`: per business use case (ads_management, …),
 *   with `estimated_time_to_regain_access` in minutes once blocked.
 * - `x-app-usage`: the app-wide Graph limit.
 *
 * No runtime imports, so the offline tests can load it.
 */

export interface MetaUsage {
    /** Highest usage percentage across the headers (0–100+). */
    maxPct: number;
    /** `development_access` or `standard_access`, when Meta says. */
    tier?: string;
    /** Minutes until Meta lets the app back in, when it is blocked. */
    regainMinutes?: number;
    /** Seconds until the ad account score resets. */
    resetSeconds?: number;
    /** The raw headers, for the log. */
    raw: Record<string, unknown>;
}

type HeaderSource = { get(name: string): string | null };

const num = (v: unknown): number | undefined => {
    const n = typeof v === 'string' ? Number(v) : v;
    return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
};

function parse(text: string | null): unknown {
    if (!text) return undefined;
    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
}

/** Read the usage headers; null when the response carries none. */
export function readMetaUsage(headers: HeaderSource): MetaUsage | null {
    const account = parse(headers.get('x-ad-account-usage')) as Record<string, unknown> | undefined;
    const buc = parse(headers.get('x-business-use-case-usage')) as Record<string, unknown> | undefined;
    const app = parse(headers.get('x-app-usage')) as Record<string, unknown> | undefined;
    if (!account && !buc && !app) return null;

    const pcts: number[] = [];
    let tier: string | undefined;
    let regainMinutes: number | undefined;
    let resetSeconds: number | undefined;

    if (account && typeof account === 'object') {
        const pct = num(account.acc_id_util_pct);
        if (pct !== undefined) pcts.push(pct);
        if (typeof account.ads_api_access_tier === 'string') tier = account.ads_api_access_tier;
        resetSeconds = num(account.reset_time_duration);
    }
    if (buc && typeof buc === 'object') {
        for (const entries of Object.values(buc)) {
            if (!Array.isArray(entries)) continue;
            for (const e of entries as Array<Record<string, unknown>>) {
                if (!e || typeof e !== 'object') continue;
                for (const key of ['call_count', 'total_cputime', 'total_time']) {
                    const pct = num(e[key]);
                    if (pct !== undefined) pcts.push(pct);
                }
                const regain = num(e.estimated_time_to_regain_access);
                if (regain !== undefined && regain > 0) regainMinutes = Math.max(regainMinutes ?? 0, regain);
                if (!tier && typeof e.ads_api_access_tier === 'string') tier = e.ads_api_access_tier;
            }
        }
    }
    if (app && typeof app === 'object') {
        for (const key of ['call_count', 'total_cputime', 'total_time']) {
            const pct = num(app[key]);
            if (pct !== undefined) pcts.push(pct);
        }
    }

    return {
        maxPct: pcts.length ? Math.max(...pcts) : 0,
        ...(tier && { tier }),
        ...(regainMinutes !== undefined && { regainMinutes }),
        ...(resetSeconds !== undefined && { resetSeconds }),
        raw: {
            ...(account !== undefined && { adAccount: account }),
            ...(buc !== undefined && { businessUseCase: buc }),
            ...(app !== undefined && { app }),
        },
    };
}

/** Log usage once it passes this share of a limit, so a batch's climb shows before the block. */
export const USAGE_LOG_PCT = 50;
