import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/server/verifyAuth';
import { runDailyCampaignCleanup } from '@/lib/server/campaignCleanup';
import { logger, serializeError } from '@/lib/logger';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * POST → the campaign cleanup, at most once per UTC day. The app calls it in
 * the background after sign-in (useCampaigns), so it runs whenever the team
 * uses the app; later calls that day return `{ ran: false }`. Team members only.
 *
 * Deletes only when Settings → Archived has it switched on
 * (`settings/global.autoDeleteOldCampaigns`); otherwise it starts the
 * warnings and logs what it would delete.
 */
export async function POST(request: NextRequest) {
    const authed = await requireAuth(request);
    if (authed instanceof NextResponse) return authed;

    try {
        const result = await runDailyCampaignCleanup({ uid: authed.uid });
        return NextResponse.json(result ? { ran: true, deleted: result.deleted.length } : { ran: false });
    } catch (err) {
        logger.error('cleanup', 'Campaign cleanup failed', { uid: authed.uid, error: serializeError(err) });
        return NextResponse.json({ error: 'Cleanup failed', code: 'CLEANUP_FAILED' }, { status: 503 });
    }
}
