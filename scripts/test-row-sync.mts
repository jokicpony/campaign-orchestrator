/**
 * Offline checks for campaigns/{id}/rows/{rowId} subcollection diffing,
 * Date/Timestamp preservation, and writeBatch chunking.
 * Run: node --experimental-strip-types --no-warnings scripts/test-row-sync.mts
 */
import assert from 'node:assert/strict';
import {
    buildRowSnapshot,
    chunkOps,
    diffRows,
    fingerprintRow,
    stripRuntimeFields,
    type PositionedRow,
} from '../src/lib/firebase/rowSync.ts';

// ─── stripRuntimeFields preserves Date and Timestamp-like objects ────────────
const created = new Date('2026-12-01T12:00:00.000Z');
const fakeTimestamp = { toDate: () => created };
const sanitized = stripRuntimeFields({
    id: 'row-1',
    createdAt: created,
    updatedAt: fakeTimestamp,
    assets: [{ id: 'a1', cachedThumbnail: 'data:image/png;base64,AAA', url: 'https://x' }],
    comments: [{ id: 'c1', text: 'looks good', createdAt: created }],
});
assert.ok(sanitized.createdAt instanceof Date, 'Date must be preserved');
assert.equal(sanitized.createdAt.toISOString(), '2026-12-01T12:00:00.000Z');
assert.equal(sanitized.updatedAt, fakeTimestamp, 'Timestamp-like object must be preserved');
assert.equal('cachedThumbnail' in sanitized.assets[0], false, 'cachedThumbnail must be stripped');
assert.ok(sanitized.comments[0].createdAt instanceof Date, 'nested comment Date must be preserved');

// ─── fingerprintRow ignores key ordering and cachedThumbnail ─────────────────
const rowA: PositionedRow = {
    id: 'r1',
    angleName: 'Hero',
    assets: [{ id: 'a1', cachedThumbnail: 'data:abc' }],
    createdAt: created,
};
const rowB: PositionedRow = {
    createdAt: created,
    assets: [{ id: 'a1' }],
    angleName: 'Hero',
    id: 'r1',
};
assert.equal(fingerprintRow(rowA, 0), fingerprintRow(rowB, 0));
assert.notEqual(fingerprintRow(rowA, 0), fingerprintRow(rowA, 1));

// ─── diffRows: initial / legacy migration upserts every row ──────────────────
const r1: PositionedRow = { id: 'r1', angleName: 'One', lastPublishedAt: '2026-12-01T00:00:00Z' };
const r2: PositionedRow = { id: 'r2', angleName: 'Two' };
const r3: PositionedRow = { id: 'r3', angleName: 'Three', lastPublishedAt: '2026-12-02T00:00:00Z' };

const initial = diffRows(undefined, [r1, r2, r3]);
assert.deepEqual(initial.upserts.map(u => [u.row.id, u.position]), [['r1', 0], ['r2', 1], ['r3', 2]]);
assert.deepEqual(initial.deletes, []);
assert.equal(initial.rowCount, 3);
assert.equal(initial.publishedRowCount, 2);

// ─── diffRows: no-op edit writes nothing ─────────────────────────────────────
const snap = buildRowSnapshot([r1, r2, r3]);
const noop = diffRows(snap, [{ ...r1 }, { ...r2 }, { ...r3 }]);
assert.deepEqual(noop.upserts, []);
assert.deepEqual(noop.deletes, []);

// ─── diffRows: single-row edit writes ONLY that row ──────────────────────────
const edited = diffRows(snap, [r1, { ...r2, angleName: 'Two (edited)' }, r3]);
assert.deepEqual(edited.upserts.map(u => [u.row.id, u.position]), [['r2', 1]]);
assert.deepEqual(edited.deletes, []);

// ─── diffRows: deleting middle row deletes r2 and re-positions r3 only ───────
const deleted = diffRows(snap, [r1, r3]);
assert.deepEqual(deleted.upserts.map(u => [u.row.id, u.position]), [['r3', 1]]);
assert.deepEqual(deleted.deletes, ['r2']);
assert.equal(deleted.rowCount, 2);
assert.equal(deleted.publishedRowCount, 2);

// ─── diffRows: appending a row writes ONLY the new row ───────────────────────
const r4: PositionedRow = { id: 'r4', angleName: 'Four' };
const appended = diffRows(snap, [r1, r2, r3, r4]);
assert.deepEqual(appended.upserts.map(u => [u.row.id, u.position]), [['r4', 3]]);
assert.deepEqual(appended.deletes, []);
assert.equal(appended.rowCount, 4);

// ─── chunkOps respects Firestore's batch ceiling ─────────────────────────────
const chunks = chunkOps(Array.from({ length: 1000 }, (_, i) => i), 450);
assert.deepEqual(chunks.map(c => c.length), [450, 450, 100]);

console.log('row sync: all checks passed');
