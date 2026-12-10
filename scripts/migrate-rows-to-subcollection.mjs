/**
 * One-time (idempotent) migration: move embedded `rows[]` arrays from
 * `campaigns/{campaignId}` documents into `campaigns/{campaignId}/rows/{rowId}`
 * subcollection documents, and record denormalized `rowCount`,
 * `publishedRowCount`, and `rowsStorage: 'subcollection'` on the parent doc.
 *
 * Safe to run multiple times: campaigns already marked `rowsStorage: 'subcollection'`
 * with no embedded `rows` array are skipped. Fresh installs don't need this script.
 *
 * Prerequisites:
 *   1. Deploy updated firestore.rules first (grants team access to /campaigns/{id}/rows/{rowId}).
 *   2. Authenticate Application Default Credentials:
 *        gcloud auth application-default login
 *
 * Usage:
 *   GCP_PROJECT_ID=my-gcp-project node scripts/migrate-rows-to-subcollection.mjs           # dry run (default)
 *   GCP_PROJECT_ID=my-gcp-project node scripts/migrate-rows-to-subcollection.mjs --apply   # live migration
 */
import { Firestore, FieldValue, Timestamp } from '@google-cloud/firestore';

const projectId = process.env.GCP_PROJECT_ID || 'my-gcp-project';
const apply = process.argv.includes('--apply');

const db = new Firestore({ projectId });

/** Recursively strip runtime-only `cachedThumbnail` and embedded `sourceAdNames` bloat while preserving Dates/Timestamps. */
function cleanValue(val) {
    if (val === null || val === undefined) return val;
    if (val instanceof Date || val instanceof Timestamp) return val;
    if (Array.isArray(val)) return val.map(cleanValue);
    if (typeof val === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(val)) {
            if (k === 'cachedThumbnail') continue;
            if (k === 'masterItem' && v && typeof v === 'object' && !Array.isArray(v)) {
                const { sourceAdNames: _drop, ...leanMaster } = v;
                void _drop;
                out[k] = cleanValue(leanMaster);
            } else {
                out[k] = cleanValue(v);
            }
        }
        return out;
    }
    return val;
}

function chunk(arr, size = 450) {
    const out = [];
    for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
    return out;
}

console.log(`Project: ${projectId}  |  mode: ${apply ? 'APPLY (writing to Firestore)' : 'DRY RUN (pass --apply to write)'}\n`);

const snap = await db.collection('campaigns').get();
let scanned = 0;
let alreadyMigrated = 0;
let migrated = 0;
let totalRowsMigrated = 0;

for (const docSnap of snap.docs) {
    scanned++;
    const data = docSnap.data();
    const hasEmbeddedRows = Array.isArray(data.rows);
    const isSubcollection = data.rowsStorage === 'subcollection';

    if (isSubcollection && !hasEmbeddedRows) {
        alreadyMigrated++;
        continue;
    }

    const rawRows = hasEmbeddedRows ? data.rows : [];
    const name = typeof data.name === 'string' ? data.name : docSnap.id;
    const publishedRowCount = rawRows.filter(r => r && r.lastPublishedAt).length;

    console.log(
        `${apply ? 'migrating' : 'would migrate'} ${docSnap.id} ("${name}"): ` +
        `${rawRows.length} row(s), ${publishedRowCount} published`
    );

    if (apply) {
        const rowsWithPos = rawRows.map((row, position) => {
            const id = (row && typeof row.id === 'string' && row.id.trim())
                ? row.id.trim()
                : `row-migrated-${position}`;
            return {
                id,
                data: {
                    ...cleanValue(row),
                    id,
                    position,
                },
            };
        });

        const parentUpdate = {
            rowsStorage: 'subcollection',
            rowCount: rowsWithPos.length,
            publishedRowCount,
            rows: FieldValue.delete(),
        };

        const batches = rowsWithPos.length > 0 ? chunk(rowsWithPos, 450) : [[]];
        for (let i = 0; i < batches.length; i++) {
            const batch = db.batch();
            for (const entry of batches[i]) {
                batch.set(docSnap.ref.collection('rows').doc(entry.id), entry.data);
            }
            if (i === batches.length - 1) {
                batch.update(docSnap.ref, parentUpdate);
            }
            await batch.commit();
        }
    }

    migrated++;
    totalRowsMigrated += rawRows.length;
}

console.log(
    `\nDone. Scanned: ${scanned}, already migrated: ${alreadyMigrated}, ` +
    `${apply ? 'migrated' : 'to migrate'}: ${migrated} campaign(s) (${totalRowsMigrated} row(s)).`
);
