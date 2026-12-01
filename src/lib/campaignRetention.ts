/**
 * Campaign retention: a campaign nobody has opened or edited for 6 months is
 * deleted, after showing "Deletes in N days" for at least 14 days, when
 * Settings → Archived has it switched on (off, it's only tagged). Opening or
 * editing it (or restoring it from Archived) starts the clock again.
 *
 * Shared by the daily cleanup (`/api/campaigns/cleanup`, on the first sign-in
 * each day) and the tags in the tab bar and Settings → Archived, so both
 * agree on the date. Meta keeps the published ads; this only clears the
 * app's workspace.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
export const RETENTION_DAYS = 180;
export const WARNING_DAYS = 14;

export interface RetentionDates {
    createdAt?: Date | null;
    /** Bumped by every save (edits, rename, archive, restore). */
    updatedAt?: Date | null;
    /** Written whenever someone opens the campaign. */
    lastOpenedAt?: Date | null;
    /** Set by the cleanup job when the warning starts. */
    deletionWarnedAt?: Date | null;
}

function valid(d: Date | null | undefined): d is Date {
    return d instanceof Date && !Number.isNaN(d.getTime());
}

/** The latest open or edit (or creation). Null when the campaign carries no dates at all. */
export function lastActivity(c: RetentionDates): Date | null {
    const times = [c.updatedAt, c.lastOpenedAt, c.createdAt].filter(valid).map(d => d.getTime());
    return times.length ? new Date(Math.max(...times)) : null;
}

/** The warning counts only if it began after the last activity; any activity cancels it. */
function currentWarning(c: RetentionDates, activity: Date): Date | null {
    return valid(c.deletionWarnedAt) && c.deletionWarnedAt.getTime() > activity.getTime() ? c.deletionWarnedAt : null;
}

/**
 * When the campaign will be deleted if nobody touches it: 6 months after the
 * last activity, and never sooner than 14 days after the warning began (a
 * campaign that's already past 6 months when first seen gets its 14 days).
 * Null when there's nothing to go on.
 */
export function deletionDate(c: RetentionDates, now: Date): Date | null {
    const activity = lastActivity(c);
    if (!activity) return null;
    const warnedAt = currentWarning(c, activity) ?? now;
    return new Date(Math.max(activity.getTime() + RETENTION_DAYS * DAY_MS, warnedAt.getTime() + WARNING_DAYS * DAY_MS));
}

/** Days until deletion, when the tag should show (14 or fewer); otherwise null. Never below 1. */
export function daysUntilDeletion(c: RetentionDates, now: Date): number | null {
    const activity = lastActivity(c);
    if (!activity || now.getTime() - activity.getTime() < (RETENTION_DAYS - WARNING_DAYS) * DAY_MS) return null;
    const date = deletionDate(c, now);
    if (!date) return null;
    return Math.max(1, Math.ceil((date.getTime() - now.getTime()) / DAY_MS));
}

export type RetentionAction = 'keep' | 'warn' | 'delete';

/**
 * What the daily job does with one campaign: start the warning once it's
 * within 14 days of 6 months idle, delete once both 6 months idle and 14 days
 * warned, otherwise leave it. A campaign with no dates is always kept.
 */
export function retentionAction(c: RetentionDates, now: Date): RetentionAction {
    const activity = lastActivity(c);
    if (!activity) return 'keep';
    const idle = now.getTime() - activity.getTime();
    if (idle < (RETENTION_DAYS - WARNING_DAYS) * DAY_MS) return 'keep';
    if (!currentWarning(c, activity)) return 'warn';
    const date = deletionDate(c, now);
    return date && now.getTime() >= date.getTime() ? 'delete' : 'keep';
}

/** Short tag text. */
export function deletionLabel(days: number): string {
    return `Deletes in ${days} day${days === 1 ? '' : 's'}`;
}
