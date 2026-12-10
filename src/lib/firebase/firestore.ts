import {
    doc,
    getDoc,
    setDoc,
    updateDoc,
    collection,
    query,
    getDocs,
    orderBy,
    runTransaction,
    serverTimestamp,
    Timestamp,
    writeBatch,
    deleteField,
} from 'firebase/firestore';
import { db } from './config';
import { AdRow, Campaign, CampaignBrief, GlobalPromptSettings, DEFAULT_GLOBAL_SETTINGS, mergeAdTypes } from '@/types';
import { retireFlexible } from '@/types/ad-types';
import {
    buildRowSnapshot,
    chunkOps,
    diffRows,
    stripRuntimeFields,
    type PositionedRow,
    type RowSnapshotMap,
} from './rowSync';

// ============================================
// Type Converters
// ============================================

// Convert Firestore timestamp to Date
function toDate(timestamp: Timestamp | Date | undefined): Date {
    if (!timestamp) return new Date();
    if (timestamp instanceof Timestamp) {
        return timestamp.toDate();
    }
    return timestamp;
}

// Convert Date to Firestore-safe object and strip undefined values
function toFirestoreData<T>(data: T): T {
    // Firestore doesn't accept undefined - strip it out
    if (data === undefined) return undefined as unknown as T;
    if (data === null) return data;
    if (data instanceof Date) {
        return Timestamp.fromDate(data) as unknown as T;
    }
    if (Array.isArray(data)) {
        return data
            .filter(item => item !== undefined)
            .map(item => toFirestoreData(item)) as unknown as T;
    }
    if (typeof data === 'object') {
        const result: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(data)) {
            // Skip undefined values - Firestore doesn't accept them
            if (value !== undefined) {
                result[key] = toFirestoreData(value);
            }
        }
        return result as T;
    }
    return data;
}

// Convert Firestore data to app types
function fromFirestoreData<T>(data: Record<string, unknown>): T {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(data)) {
        if (value instanceof Timestamp) {
            result[key] = value.toDate();
        } else if (Array.isArray(value)) {
            result[key] = value.map(item =>
                typeof item === 'object' && item !== null
                    ? fromFirestoreData(item as Record<string, unknown>)
                    : item
            );
        } else if (typeof value === 'object' && value !== null) {
            result[key] = fromFirestoreData(value as Record<string, unknown>);
        } else {
            result[key] = value;
        }
    }
    return result as T;
}

// ============================================
// Campaign CRUD
// ============================================

const campaignsCollection = collection(db, 'campaigns');
const rowsCollectionFor = (campaignId: string) => collection(db, 'campaigns', campaignId, 'rows');

// Last committed row fingerprints per campaign (subcollection storage), used so
// `updateCampaign` only writes rows that were added, modified, reordered, or deleted.
const lastPersistedRows = new Map<string, RowSnapshotMap>();

/** A campaign as the app uses it: dates restored, and retired Flexible rows opened as Multi-Media. */
function campaignFromDoc(data: Record<string, unknown>, id: string): Campaign {
    const campaign = fromFirestoreData<Campaign>(data);
    const isSubcollection = campaign.rowsStorage === 'subcollection';
    const rows = isSubcollection ? [] : (campaign.rows ?? []).map(retireFlexible);
    const rowCount = isSubcollection
        ? (typeof campaign.rowCount === 'number' ? campaign.rowCount : 0)
        : rows.length;
    const publishedRowCount = isSubcollection
        ? (typeof campaign.publishedRowCount === 'number' ? campaign.publishedRowCount : 0)
        : rows.filter(r => r.lastPublishedAt).length;
    return { ...campaign, id, rows, rowCount, publishedRowCount };
}

function rowFromSubdoc(data: Record<string, unknown>, id: string): { row: AdRow; position: number } {
    const raw = fromFirestoreData<AdRow & { position?: number }>(data);
    const position = typeof raw.position === 'number' ? raw.position : Number.MAX_SAFE_INTEGER;
    const { position: _pos, ...rest } = raw;
    void _pos;
    return {
        row: retireFlexible({ ...rest, id } as AdRow),
        position,
    };
}

export async function getCampaign(campaignId: string): Promise<Campaign | null> {
    const docRef = doc(db, 'campaigns', campaignId);
    const [docSnap, rowsSnap] = await Promise.all([
        getDoc(docRef),
        getDocs(rowsCollectionFor(campaignId)),
    ]);

    if (!docSnap.exists()) {
        lastPersistedRows.delete(campaignId);
        return null;
    }

    const data = docSnap.data();
    const base = campaignFromDoc(data, docSnap.id);

    if (data.rowsStorage === 'subcollection' || !rowsSnap.empty) {
        const entries = rowsSnap.docs.map(d => rowFromSubdoc(d.data(), d.id));
        entries.sort((a, b) => {
            if (a.position !== b.position) return a.position - b.position;
            const at = a.row.createdAt ? new Date(a.row.createdAt).getTime() : 0;
            const bt = b.row.createdAt ? new Date(b.row.createdAt).getTime() : 0;
            return at - bt;
        });
        const rows = entries.map(e => e.row);
        lastPersistedRows.set(campaignId, buildRowSnapshot(rows as unknown as PositionedRow[]));
        return {
            ...base,
            rows,
            rowsStorage: 'subcollection',
            rowCount: rows.length,
            publishedRowCount: rows.filter(r => r.lastPublishedAt).length,
        };
    }

    // Legacy campaign whose rows still live on the parent document; leaving it out
    // of `lastPersistedRows` ensures the first edit migrates all rows cleanly.
    lastPersistedRows.delete(campaignId);
    return base;
}

export async function createCampaign(userId: string, name: string): Promise<Campaign> {
    const defaultBrief: CampaignBrief = {
        keyMessages: '',
        driveFolderUrl: null,
        contextLinks: [],
        contextPages: [],
    };

    const now = new Date();
    const parentFields = {
        name,
        status: 'draft' as const,
        rowsStorage: 'subcollection' as const,
        rowCount: 0,
        publishedRowCount: 0,
        palette: {
            historical: [],
            active: [],
        },
        brief: defaultBrief,
    };

    // Add Firestore-specific fields for shared workspace (no embedded `rows` array)
    const firestoreData = {
        ...toFirestoreData(parentFields),
        createdBy: userId,  // Who created it (for attribution, not access control)
        lockedBy: null,
        lockedAt: null,
        metaAdAccountId: null,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
    };

    const docRef = doc(campaignsCollection);
    await setDoc(docRef, firestoreData);
    lastPersistedRows.set(docRef.id, new Map());

    return {
        ...parentFields,
        id: docRef.id,
        rows: [],
        createdAt: now,
        updatedAt: now,
    };
}

// Strip runtime-only cachedThumbnail from Asset objects before persisting.
// These are base64 data URLs (30-100KB each) that get re-fetched from Google Drive on load.
export function stripCachedThumbnails<T>(data: T): T {
    return stripRuntimeFields(data);
}

export async function updateCampaign(
    campaignId: string,
    updates: Partial<Campaign>
): Promise<void> {
    const docRef = doc(db, 'campaigns', campaignId);
    const { rows, ...metaUpdates } = updates;

    // Metadata-only update (name, brief, palette, archiveStatus, etc.): touch only the parent doc
    if (rows === undefined) {
        const sanitizedMeta = stripRuntimeFields(metaUpdates);
        await updateDoc(docRef, {
            ...toFirestoreData(sanitizedMeta),
            updatedAt: serverTimestamp(),
        });
        return;
    }

    // Row update: diff against the last committed subcollection snapshot so only
    // added, modified, reordered, or deleted row documents are written.
    const previous = lastPersistedRows.get(campaignId);
    const diff = diffRows(previous, rows as unknown as PositionedRow[]);
    const deletes = [...diff.deletes];

    // If this campaign hasn't been synced into the snapshot cache yet (e.g., first
    // edit on a legacy campaign), inspect existing subdoc IDs so deletions aren't missed.
    if (!previous) {
        const existingSnap = await getDocs(rowsCollectionFor(campaignId));
        for (const existingDoc of existingSnap.docs) {
            if (!diff.nextSnapshot.has(existingDoc.id)) {
                deletes.push(existingDoc.id);
            }
        }
    }

    type RowOp =
        | { kind: 'set'; id: string; data: Record<string, unknown> }
        | { kind: 'delete'; id: string };

    const rowOps: RowOp[] = [
        ...diff.upserts.map(({ row, position }) => ({
            kind: 'set' as const,
            id: row.id,
            data: toFirestoreData({
                ...stripRuntimeFields(row),
                position,
            }) as Record<string, unknown>,
        })),
        ...deletes.map(id => ({ kind: 'delete' as const, id })),
    ];

    const sanitizedMeta = stripRuntimeFields(metaUpdates);
    const parentUpdate: Record<string, unknown> = {
        ...toFirestoreData(sanitizedMeta),
        rowsStorage: 'subcollection',
        rowCount: diff.rowCount,
        publishedRowCount: diff.publishedRowCount,
        rows: deleteField(),
        updatedAt: serverTimestamp(),
    };

    // Commit in batches of <= 450 row ops (Firestore's hard limit is 500 ops/batch).
    // The parent doc update lands in the final batch so `rowsStorage: 'subcollection'`
    // and `rows: deleteField()` only commit after every row write succeeds.
    const chunks = rowOps.length > 0 ? chunkOps(rowOps, 450) : [[]];
    for (let i = 0; i < chunks.length; i++) {
        const batch = writeBatch(db);
        for (const op of chunks[i]) {
            const rowRef = doc(db, 'campaigns', campaignId, 'rows', op.id);
            if (op.kind === 'set') {
                batch.set(rowRef, op.data);
            } else {
                batch.delete(rowRef);
            }
        }
        if (i === chunks.length - 1) {
            batch.update(docRef, parentUpdate);
        }
        await batch.commit();
    }

    // Update the snapshot cache only after Firestore confirms every batch committed.
    lastPersistedRows.set(campaignId, diff.nextSnapshot);
}

/**
 * Record that someone opened the campaign, which restarts its 6-month
 * retention clock (src/lib/campaignRetention.ts). Leaves `updatedAt` alone.
 */
export async function markCampaignOpened(campaignId: string): Promise<void> {
    await updateDoc(doc(db, 'campaigns', campaignId), { lastOpenedAt: serverTimestamp() });
}

/** Tab order only. Reordering isn't activity, so `updatedAt` is left alone. */
export async function setCampaignPosition(campaignId: string, position: number): Promise<void> {
    await updateDoc(doc(db, 'campaigns', campaignId), { position });
}

export async function deleteCampaign(campaignId: string): Promise<void> {
    const docRef = doc(db, 'campaigns', campaignId);
    const rowsSnap = await getDocs(rowsCollectionFor(campaignId));
    const chunks = rowsSnap.docs.length > 0 ? chunkOps(rowsSnap.docs, 450) : [[]];
    for (let i = 0; i < chunks.length; i++) {
        const batch = writeBatch(db);
        for (const rowDoc of chunks[i]) {
            batch.delete(rowDoc.ref);
        }
        if (i === chunks.length - 1) {
            batch.delete(docRef);
        }
        await batch.commit();
    }
    lastPersistedRows.delete(campaignId);
}

/**
 * List ALL campaigns in the shared workspace.
 * This is a team tool - all authenticated users see all campaigns.
 * The `createdBy` field tracks who created it, but doesn't restrict access.
 */
export async function listAllCampaigns(): Promise<Campaign[]> {
    const q = query(
        campaignsCollection,
        orderBy('createdAt', 'desc')
    );

    const snapshot = await getDocs(q);
    const campaigns: Campaign[] = [];

    snapshot.forEach((doc) => {
        campaigns.push(campaignFromDoc(doc.data(), doc.id));
    });

    // Sort by position (if set), then by createdAt
    return campaigns.sort((a, b) => {
        // If both have positions, sort by position (ascending)
        if (a.position !== undefined && b.position !== undefined) {
            return a.position - b.position;
        }
        // Items with position come first
        if (a.position !== undefined) return -1;
        if (b.position !== undefined) return 1;
        // Otherwise sort by createdAt descending (newest first)
        return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    });
}


// ============================================
// Locking (Soft Lock Pattern)
// ============================================

const LOCK_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes

export async function acquireLock(
    campaignId: string,
    userId: string,
    userName?: string
): Promise<{ success: boolean; lockedBy?: string; lockedByName?: string }> {
    const docRef = doc(db, 'campaigns', campaignId);
    return runTransaction(db, async (tx) => {
        const docSnap = await tx.get(docRef);
        if (!docSnap.exists()) {
            return { success: false };
        }

        const data = docSnap.data();
        const lockedBy = data.lockedBy;
        const lockedByName = data.lockedByName;
        const lockedAt = data.lockedAt ? toDate(data.lockedAt) : null;

        // Check if another user holds a non-expired lock
        if (lockedBy && lockedBy !== userId && lockedAt) {
            const lockAge = Date.now() - lockedAt.getTime();
            if (lockAge < LOCK_TIMEOUT_MS) {
                return { success: false, lockedBy, lockedByName };
            }
        }

        tx.update(docRef, {
            lockedBy: userId,
            lockedByName: userName || null,
            lockedAt: serverTimestamp(),
        });
        return { success: true };
    });
}

export async function releaseLock(campaignId: string, userId: string): Promise<void> {
    const docRef = doc(db, 'campaigns', campaignId);
    await runTransaction(db, async (tx) => {
        const docSnap = await tx.get(docRef);
        if (!docSnap.exists()) return;
        // Only clear the lock if this user still owns it — viewing a teammate's
        // locked campaign and clicking away must never unlock it.
        if (docSnap.data().lockedBy !== userId) return;
        tx.update(docRef, {
            lockedBy: null,
            lockedByName: null,
            lockedAt: null,
        });
    });
}

export async function refreshLock(campaignId: string, userId: string): Promise<boolean> {
    const docRef = doc(db, 'campaigns', campaignId);
    return runTransaction(db, async (tx) => {
        const docSnap = await tx.get(docRef);
        if (!docSnap.exists()) return false;
        if (docSnap.data().lockedBy !== userId) return false;
        tx.update(docRef, { lockedAt: serverTimestamp() });
        return true;
    });
}

// ============================================
// Users
// ============================================

export async function initializeUserDocument(
    userId: string,
    displayName: string,
    email: string,
    photoURL?: string
): Promise<void> {
    const docRef = doc(db, 'users', userId);
    const docSnap = await getDoc(docRef);

    if (!docSnap.exists()) {
        await setDoc(docRef, {
            displayName,
            email,
            photoURL: photoURL || null,
            createdAt: serverTimestamp(),
        });
    }
}

// ============================================
// Global Settings (Shared across all campaigns)
// ============================================

const globalSettingsRef = doc(db, 'settings', 'global');

/**
 * Get global prompt settings. Returns defaults if not yet configured.
 */
export async function getGlobalSettings(): Promise<GlobalPromptSettings> {
    const docSnap = await getDoc(globalSettingsRef);

    if (!docSnap.exists()) {
        return DEFAULT_GLOBAL_SETTINGS;
    }

    const raw = fromFirestoreData<Record<string, unknown>>(docSnap.data());
    const settings = { ...DEFAULT_GLOBAL_SETTINGS, ...raw } as GlobalPromptSettings & Record<string, unknown>;
    // Before Oct 2026 the copywriter had a persona, brand knowledge, an emoji
    // setting and a persona catalog. Fold them into the two text boxes the
    // first time; the next save writes brandVoice/targetPersonas.
    if (typeof raw.brandVoice !== 'string') settings.brandVoice = legacyBrandVoice(raw);
    if (typeof raw.targetPersonas !== 'string') settings.targetPersonas = legacyPersonas(raw);
    for (const key of LEGACY_SETTINGS_KEYS) delete settings[key];
    // Saved adTypes may predate newer built-in types (e.g. Carousel) —
    // normalize here so consumers always see the full list
    return {
        ...settings,
        adTypes: mergeAdTypes(settings.adTypes),
    };
}

const LEGACY_SETTINGS_KEYS = [
    'copywriterPersona', 'brandKnowledge', 'emojiDensity', 'modifiers', 'iterationActions',
    'products', 'customerPersonas', 'defaultTemperature', 'aiProvider', 'aiModel', 'providerKeys',
];

const LEGACY_EMOJI: Record<string, string> = {
    none: 'Never use emoji.',
    sparse: 'Use emoji sparingly: at most one per piece of copy.',
    liberal: 'Emoji are welcome.',
};

export function legacyBrandVoice(raw: Record<string, unknown>): string {
    const parts = [raw.copywriterPersona, raw.brandKnowledge, LEGACY_EMOJI[String(raw.emojiDensity)]]
        .filter((p): p is string => typeof p === 'string' && p.trim() !== '')
        .map(p => p.trim());
    return parts.join('\n\n');
}

export function legacyPersonas(raw: Record<string, unknown>): string {
    if (!Array.isArray(raw.customerPersonas)) return '';
    return (raw.customerPersonas as { name?: string; description?: string }[])
        .filter(p => p && (p.name || p.description))
        .map(p => [p.name, p.description].filter(Boolean).join(': '))
        .join('\n\n');
}

/**
 * Update global prompt settings (merge with existing).
 */
export async function updateGlobalSettings(
    updates: Partial<GlobalPromptSettings>
): Promise<void> {
    const firestoreData = {
        ...toFirestoreData(updates),
        updatedAt: serverTimestamp(),
    };

    await setDoc(globalSettingsRef, firestoreData, { merge: true });
}

/**
 * Initialize global settings if they don't exist.
 */
export async function initializeGlobalSettings(): Promise<void> {
    const docSnap = await getDoc(globalSettingsRef);

    if (!docSnap.exists()) {
        await setDoc(globalSettingsRef, {
            ...toFirestoreData(DEFAULT_GLOBAL_SETTINGS),
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
        });
    }
}
