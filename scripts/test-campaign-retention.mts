/**
 * Offline checks for campaign retention: last activity, the 14-day warning,
 * when the daily job warns or deletes, and the tag's day count.
 * Run: node --experimental-strip-types --no-warnings scripts/test-campaign-retention.mts
 */
import assert from 'node:assert/strict';
import { daysUntilDeletion, deletionDate, lastActivity, retentionAction, RETENTION_DAYS, WARNING_DAYS } from '../src/lib/campaignRetention.ts';

const now = new Date('2026-11-19T10:00:00Z');
const daysAgo = (n: number) => new Date(now.getTime() - n * 86_400_000);

// Last activity is the latest of edit, open and creation.
assert.equal(lastActivity({ createdAt: daysAgo(300), updatedAt: daysAgo(200), lastOpenedAt: daysAgo(10) })?.getTime(), daysAgo(10).getTime());
assert.equal(lastActivity({}), null);
assert.equal(lastActivity({ updatedAt: new Date('nope') }), null);

// Recent: kept, no tag.
assert.equal(retentionAction({ updatedAt: daysAgo(30) }, now), 'keep');
assert.equal(daysUntilDeletion({ updatedAt: daysAgo(30) }, now), null);
// Just short of the warning window: kept, no tag.
assert.equal(retentionAction({ updatedAt: daysAgo(RETENTION_DAYS - WARNING_DAYS - 1) }, now), 'keep');

// Entering the window: the job starts the warning; the tag shows 14 days.
const entering = { updatedAt: daysAgo(RETENTION_DAYS - WARNING_DAYS) };
assert.equal(retentionAction(entering, now), 'warn');
assert.equal(daysUntilDeletion(entering, now), 14);

// Warned, not yet due: kept, tag counts down.
const warned = { updatedAt: daysAgo(175), deletionWarnedAt: daysAgo(9) };
assert.equal(retentionAction(warned, now), 'keep');
assert.equal(daysUntilDeletion(warned, now), 5);

// Warned 14 days ago and 6 months idle: deleted.
assert.equal(retentionAction({ updatedAt: daysAgo(181), deletionWarnedAt: daysAgo(14) }, now), 'delete');

// Years idle but never warned (first run after launch): warn first, never delete straight away.
const ancient = { createdAt: daysAgo(900), updatedAt: daysAgo(800) };
assert.equal(retentionAction(ancient, now), 'warn');
assert.equal(daysUntilDeletion(ancient, now), 14);
// ...and still kept 13 days after the warning.
assert.equal(retentionAction({ ...ancient, deletionWarnedAt: daysAgo(13) }, now), 'keep');
assert.equal(daysUntilDeletion({ ...ancient, deletionWarnedAt: daysAgo(13) }, now), 1);
assert.equal(retentionAction({ ...ancient, deletionWarnedAt: daysAgo(14) }, now), 'delete');

// Opening it after the warning cancels the warning: no tag, kept.
const reopened = { updatedAt: daysAgo(400), deletionWarnedAt: daysAgo(20), lastOpenedAt: daysAgo(2) };
assert.equal(retentionAction(reopened, now), 'keep');
assert.equal(daysUntilDeletion(reopened, now), null);
// A stale warning from before the last edit doesn't count: a new one starts.
assert.equal(retentionAction({ updatedAt: daysAgo(170), deletionWarnedAt: daysAgo(200) }, now), 'warn');

// Never sooner than 14 days after the warning, never later than needed.
assert.equal(deletionDate({ updatedAt: daysAgo(170), deletionWarnedAt: daysAgo(1) }, now)?.getTime(), daysAgo(1 - WARNING_DAYS).getTime());
// No dates at all: always kept.
assert.equal(retentionAction({}, now), 'keep');
assert.equal(daysUntilDeletion({}, now), null);

console.log('campaign retention: all checks passed');
