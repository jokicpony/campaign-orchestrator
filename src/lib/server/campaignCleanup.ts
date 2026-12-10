import { FieldValue, Timestamp, type QueryDocumentSnapshot } from '@google-cloud/firestore';
import { getServerFirestore } from './gcpFirestore';
import { logger, serializeError } from '@/lib/logger';
import { lastActivity, retentionAction, type RetentionDates } from '@/lib/campaignRetention';

/**
 * The daily campaign cleanup (src/lib/campaignRetention.ts has the rules).
 * Starts the 14-day warning on campaigns idle for over 5½ months and, when
 * `delete` is true (Settings → Archived switch), deletes those idle 6 months whose warning has run out.
 *
 * Every write carries the read's update time as a precondition, so a
 * campaign someone opened or edited since the read is left alone. Each run is
 * logged and recorded in `campaignCleanup/{day}` (server-only: firestore.rules'
 * catch-all denies clients), which also makes it run once a day at most.
 * Usage history (`aiUsage`) is never touched.
 */

const COLLECTION = 'campaigns';
const LOG_COLLECTION = 'campaignCleanup';
/** A cap per run, so a bug can't empty the workspace in one go. */
export const MAX_DELETES_PER_RUN = 25;
/** Stop processing with headroom before Vercel's 60 s maxDuration so the completion record always writes. */
const CLEANUP_BUDGET_MS = 45_000;
const CLEANUP_CONCURRENCY = 5;

interface CampaignSummary { id: string; name: string; lastActivity: string | null; archived: boolean }

export interface CleanupResult {
    mode: 'delete' | 'dry-run';
    checked: number;
    warned: CampaignSummary[];
    deleted: CampaignSummary[];
    /** Due for deletion but left: dry run, over the cap, or touched since the read. */
    due: CampaignSummary[];
    failed: { id: string; name: string; error: string }[];
}

function asDate(v: unknown): Date | null {
    if (v instanceof Timestamp) return v.toDate();
    if (v instanceof Date) return v;
    if (typeof v === 'string' && v) {
        const d = new Date(v);
        return Number.isNaN(d.getTime()) ? null : d;
    }
    return null;
}

function datesOf(doc: QueryDocumentSnapshot): RetentionDates {
    const d = doc.data();
    return {
        createdAt: asDate(d.createdAt),
        updatedAt: asDate(d.updatedAt),
        lastOpenedAt: asDate(d.lastOpenedAt),
        deletionWarnedAt: asDate(d.deletionWarnedAt),
    };
}

function summary(doc: QueryDocumentSnapshot, dates: RetentionDates): CampaignSummary {
    const d = doc.data();
    return {
        id: doc.id,
        name: typeof d.name === 'string' ? d.name : '',
        lastActivity: lastActivity(dates)?.toISOString() ?? null,
        archived: d.archiveStatus === 'archived',
    };
}

export async function runCampaignCleanup({ now = new Date(), delete: doDelete }: { now?: Date; delete: boolean }): Promise<CleanupResult> {
    const deadline = Date.now() + CLEANUP_BUDGET_MS;
    const db = getServerFirestore();
    // Only the fields the rules need — rows can be large.
    const snap = await db.collection(COLLECTION)
        .select('name', 'archiveStatus', 'createdAt', 'updatedAt', 'lastOpenedAt', 'deletionWarnedAt')
        .get();

    const result: CleanupResult = { mode: doDelete ? 'delete' : 'dry-run', checked: snap.size, warned: [], deleted: [], due: [], failed: [] };

    const tasks: Array<{ doc: QueryDocumentSnapshot; action: 'warn' | 'delete'; info: CampaignSummary }> = [];
    for (const doc of snap.docs) {
        const dates = datesOf(doc);
        const action = retentionAction(dates, now);
        if (action === 'keep') continue;
        tasks.push({ doc, action, info: summary(doc, dates) });
    }

    let nextIdx = 0;
    let deletesClaimed = 0;
    const worker = async () => {
        for (;;) {
            if (Date.now() >= deadline) return;
            const idx = nextIdx++;
            if (idx >= tasks.length) return;
            const { doc, action, info } = tasks[idx];
            try {
                if (action === 'warn') {
                    // The warning shows in the app in both modes: it's the preview.
                    await doc.ref.update({ deletionWarnedAt: FieldValue.serverTimestamp() }, { lastUpdateTime: doc.updateTime });
                    result.warned.push(info);
                } else if (!doDelete || deletesClaimed >= MAX_DELETES_PER_RUN) {
                    result.due.push(info);
                } else {
                    deletesClaimed++;
                    // Precondition on the parent doc first so a campaign opened or edited since
                    // the read is untouched (including its rows subcollection).
                    await doc.ref.delete({ lastUpdateTime: doc.updateTime });
                    // Now recursively clean up the campaigns/{id}/rows subcollection.
                    await db.recursiveDelete(doc.ref).catch(subErr => {
                        logger.warn('cleanup', 'Subcollection cleanup failed after parent delete', {
                            id: info.id, error: serializeError(subErr),
                        });
                    });
                    result.deleted.push(info);
                    logger.info('cleanup', 'Campaign deleted', { ...info });
                }
            } catch (err) {
                // FAILED_PRECONDITION (9): someone opened or edited it since the read. Leave it.
                const code = (err as { code?: unknown }).code;
                if (code === 9) {
                    logger.info('cleanup', 'Campaign changed since the read; left alone', { id: info.id, name: info.name });
                    continue;
                }
                result.failed.push({ id: info.id, name: info.name, error: err instanceof Error ? err.message : String(err) });
                logger.error('cleanup', 'Campaign cleanup step failed', { id: info.id, action, error: serializeError(err) });
            }
        }
    };

    await Promise.all(
        Array.from({ length: Math.min(CLEANUP_CONCURRENCY, tasks.length) }, () => worker())
    );

    logger.info('cleanup', 'Campaign cleanup finished', {
        mode: result.mode,
        checked: result.checked,
        warned: result.warned.length,
        deleted: result.deleted.length,
        due: result.due.length,
        failed: result.failed.length,
        dueNames: result.due.map(c => c.name),
    });

    // A durable record (Vercel logs don't keep long), in the day's doc.
    try {
        const day = now.toISOString().slice(0, 10);
        await db.collection(LOG_COLLECTION).doc(day).set({
            day,
            finishedAt: FieldValue.serverTimestamp(),
            mode: result.mode,
            checked: result.checked,
            due: result.due,
            ...(result.warned.length ? { warned: FieldValue.arrayUnion(...result.warned) } : {}),
            ...(result.deleted.length ? { deleted: FieldValue.arrayUnion(...result.deleted) } : {}),
            ...(result.failed.length ? { failed: FieldValue.arrayUnion(...result.failed) } : {}),
        }, { merge: true });
    } catch (err) {
        logger.warn('cleanup', 'Cleanup record not written', { error: serializeError(err) });
    }

    return result;
}

/**
 * Run the cleanup if nobody has yet today (UTC): the first caller creates
 * `campaignCleanup/{day}`, and everyone after gets null. If the run itself
 * throws, the claim is removed so a later sign-in can try again.
 */
export async function runDailyCampaignCleanup({ uid, now = new Date() }: { uid: string; now?: Date }): Promise<CleanupResult | null> {
    const db = getServerFirestore();
    const ref = db.collection(LOG_COLLECTION).doc(now.toISOString().slice(0, 10));
    try {
        await ref.create({ day: ref.id, startedAt: FieldValue.serverTimestamp(), startedBy: uid });
    } catch (err) {
        if ((err as { code?: unknown }).code === 6) return null; // ALREADY_EXISTS: today's run is done or running
        throw err;
    }
    try {
        // Deletes only when the team turned it on (Settings → Archived); read
        // after the claim so a fresh switch counts. Off means tags only.
        const settings = await db.collection('settings').doc('global').get();
        const doDelete = settings.get('autoDeleteOldCampaigns') === true;
        return await runCampaignCleanup({ now, delete: doDelete });
    } catch (err) {
        await ref.delete().catch(() => {});
        throw err;
    }
}
