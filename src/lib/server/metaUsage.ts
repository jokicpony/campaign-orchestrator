import { AsyncLocalStorage } from 'node:async_hooks';
import { readMetaUsage, USAGE_LOG_PCT, type MetaUsage } from '@/lib/meta/metaUsage';
import { logger } from '@/lib/logger';

// The Meta usage seen while one request runs, so the route can pass it to
// the browser (`x-meta-usage`), where the publish wizard paces itself.
const requestUsage = new AsyncLocalStorage<{ usage: MetaUsage | null }>();

// The access tier is logged once per server instance, so the logs always say
// which cap applies (Development: 60 points per 5 minutes; Standard: 9,000).
let tierLogged = false;

/**
 * Log Meta's rate-limit usage from a Graph response: the tier once, then
 * any response past half a limit, blocked, or failed. Never throws.
 */
export function noteMetaUsage(response: Response, context: string, failed = false): void {
    try {
        const usage = readMetaUsage(response.headers);
        if (!usage) return;
        const store = requestUsage.getStore();
        if (store && (!store.usage || usage.maxPct >= store.usage.maxPct)) {
            store.usage = { ...usage, tier: usage.tier ?? store.usage?.tier };
        }
        if (usage.tier && !tierLogged) {
            tierLogged = true;
            logger.info('meta-usage', 'Marketing API access tier', { tier: usage.tier, context });
        }
        if (failed || usage.maxPct >= USAGE_LOG_PCT || usage.regainMinutes) {
            logger.warn('meta-usage', 'Meta rate-limit usage', {
                context,
                maxPct: usage.maxPct,
                tier: usage.tier,
                regainMinutes: usage.regainMinutes,
                resetSeconds: usage.resetSeconds,
                headers: usage.raw,
            });
        }
    } catch {
        // Diagnostics only
    }
}

/**
 * Record a pre-parsed Meta usage reading returned by a downstream helper
 * (such as the Cloud Run transcode-and-upload function) into the current
 * request's `x-meta-usage` header store.
 */
export function noteMetaUsageReading(reading: unknown, context: string, failed = false): void {
    try {
        if (!reading || typeof reading !== 'object') return;
        const r = reading as { pct?: unknown; tier?: unknown; regainMinutes?: unknown };
        const pct = typeof r.pct === 'number' && Number.isFinite(r.pct) ? r.pct : null;
        if (pct === null) return;
        const tier = typeof r.tier === 'string' ? r.tier : undefined;
        const regainMinutes = typeof r.regainMinutes === 'number' && Number.isFinite(r.regainMinutes)
            ? r.regainMinutes
            : undefined;
        const store = requestUsage.getStore();
        if (store && (!store.usage || pct >= store.usage.maxPct)) {
            store.usage = {
                maxPct: pct,
                tier: tier ?? store.usage?.tier,
                regainMinutes,
                raw: {},
            };
        }
        if (failed || pct >= USAGE_LOG_PCT || regainMinutes) {
            logger.warn('meta-usage', 'Meta rate-limit usage (forwarded)', {
                context, maxPct: pct, tier, regainMinutes,
            });
        }
    } catch {
        // Diagnostics only
    }
}

/**
 * Wrap a Meta route so its response carries the highest Meta usage seen
 * while it ran, as `x-meta-usage: {"pct":…,"tier":…,"regainMinutes":…}`.
 * The publish wizard reads it to pace itself (`src/lib/meta/metaPacer.ts`).
 */
export function withMetaUsage<Req extends Request>(
    handler: (request: Req) => Promise<Response>,
): (request: Req) => Promise<Response> {
    return async (request: Req) => {
        const store: { usage: MetaUsage | null } = { usage: null };
        const response = await requestUsage.run(store, () => handler(request));
        if (store.usage) {
            try {
                response.headers.set('x-meta-usage', JSON.stringify({
                    pct: Math.round(store.usage.maxPct * 10) / 10,
                    ...(store.usage.tier && { tier: store.usage.tier }),
                    ...(store.usage.regainMinutes && { regainMinutes: store.usage.regainMinutes }),
                }));
            } catch {
                // Immutable headers (a passthrough response): skip it
            }
        }
        return response;
    };
}
