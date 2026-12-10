import { FieldValue } from '@google-cloud/firestore';
import { getServerFirestore } from './gcpFirestore';
import { logger, serializeError } from '@/lib/logger';
import { costMicros, dayKey, sumTotals, USAGE_KINDS, usageDocId, type UsageDay, type UsageKind } from '@/lib/ai/usage';

/**
 * Daily AI usage totals, one document per model per UTC day in `aiUsage`
 * (server-only: firestore.rules denies every client; this IAM client bypasses
 * the rules). Totals only, for the whole team and per person (uid → email,
 * calls, cost): no copy text, no per-request rows.
 */
const COLLECTION = 'aiUsage';
/** Recording never holds a request up for long, and never fails it. */
const RECORD_TIMEOUT_MS = 3000;

export async function recordAiUsage(entry: {
    uid: string;
    email?: string;
    model: string;
    kind: UsageKind;
    inputTokens?: number;
    cachedTokens?: number;
    outputTokens?: number;
}): Promise<void> {
    const inputTokens = entry.inputTokens ?? 0;
    const outputTokens = entry.outputTokens ?? 0;
    if (inputTokens === 0 && outputTokens === 0) return;
    const cachedTokens = entry.cachedTokens ?? 0;
    const now = new Date();
    const day = dayKey(now);
    const cost = costMicros(entry.model, day, { inputTokens, cachedTokens, outputTokens });
    try {
        // Shard by uid so concurrent team generations never contend on a single Firestore doc
        const write = getServerFirestore().collection(COLLECTION).doc(usageDocId(day, entry.model, entry.uid)).set({
            day,
            model: entry.model,
            updatedAt: now,
            kinds: {
                [entry.kind]: {
                    calls: FieldValue.increment(1),
                    inputTokens: FieldValue.increment(inputTokens),
                    cachedTokens: FieldValue.increment(cachedTokens),
                    outputTokens: FieldValue.increment(outputTokens),
                    costMicros: FieldValue.increment(cost),
                },
            },
            people: {
                [entry.uid]: {
                    ...(entry.email ? { email: entry.email } : {}),
                    calls: FieldValue.increment(1),
                    costMicros: FieldValue.increment(cost),
                },
            },
        }, { merge: true });
        // Prevent unhandled rejection if `timeout` wins Promise.race and `write` rejects later
        write.catch(() => {});
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), RECORD_TIMEOUT_MS); });
        await Promise.race([write, timeout]).finally(() => clearTimeout(timer));
    } catch (err) {
        logger.warn('ai', 'Usage not recorded', { uid: entry.uid, model: entry.model, kind: entry.kind, error: serializeError(err) });
    }
}

/** Every model's daily totals from `fromDay` (YYYY-MM-DD) on, merging per-user shards and legacy docs. */
export async function readAiUsage(fromDay: string): Promise<UsageDay[]> {
    const snap = await getServerFirestore().collection(COLLECTION).where('day', '>=', fromDay).get();
    const merged = new Map<string, UsageDay>();
    for (const doc of snap.docs) {
        const d = doc.data() as { day: string; model: string; kinds?: UsageDay['kinds']; people?: UsageDay['people'] };
        const key = `${d.day}\0${d.model}`;
        let agg = merged.get(key);
        if (!agg) {
            agg = { day: d.day, model: d.model, priced: false, kinds: {}, people: {} };
            merged.set(key, agg);
        }
        if (d.kinds) {
            for (const kind of USAGE_KINDS) {
                if (d.kinds[kind]) {
                    agg.kinds[kind] = sumTotals([agg.kinds[kind], d.kinds[kind]]);
                }
            }
        }
        if (d.people) {
            for (const [uid, person] of Object.entries(d.people)) {
                const prev = agg.people[uid];
                agg.people[uid] = {
                    email: person.email ?? prev?.email,
                    calls: (prev?.calls ?? 0) + (person.calls ?? 0),
                    costMicros: (prev?.costMicros ?? 0) + (person.costMicros ?? 0),
                };
            }
        }
    }
    return [...merged.values()];
}
