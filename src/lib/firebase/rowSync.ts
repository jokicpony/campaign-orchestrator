/**
 * Pure row-diffing and snapshot helpers for the `campaigns/{campaignId}/rows/{rowId}`
 * subcollection. Kept free of Firebase SDK imports so it can be unit-tested offline.
 */

export interface PositionedRow {
    id: string;
    lastPublishedAt?: string;
    [key: string]: unknown;
}

export type RowSnapshotMap = Map<string, string>;

export interface RowDiff<T extends PositionedRow> {
    /** Rows that were added, modified, or moved to a new position. */
    upserts: Array<{ row: T; position: number }>;
    /** Row IDs that existed in the previous snapshot and are no longer present. */
    deletes: string[];
    /** Snapshot map to store AFTER the Firestore write succeeds. */
    nextSnapshot: RowSnapshotMap;
    /** Denormalized counts to keep on the parent campaign document. */
    rowCount: number;
    publishedRowCount: number;
}

/**
 * Strip runtime-only `cachedThumbnail` fields from any nested value while
 * preserving `Date` and Firestore `Timestamp`-like instances (anything with `toDate`).
 */
export function stripRuntimeFields<T>(data: T): T {
    if (data === null || data === undefined) return data;
    if (data instanceof Date) return data;
    if (typeof data === 'object' && typeof (data as { toDate?: unknown }).toDate === 'function') {
        return data;
    }
    if (Array.isArray(data)) {
        return data.map(item => stripRuntimeFields(item)) as unknown as T;
    }
    if (typeof data === 'object') {
        const result: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
            if (key === 'cachedThumbnail') continue;
            result[key] = stripRuntimeFields(value);
        }
        return result as T;
    }
    return data;
}

/**
 * Deterministic fingerprint for a row at a given `position`.
 * Strips `cachedThumbnail` and sorts object keys so equivalent objects always hash identically.
 */
export function fingerprintRow(row: PositionedRow, position: number): string {
    const normalize = (val: unknown): unknown => {
        if (val === undefined) return undefined;
        if (val === null) return null;
        if (val instanceof Date) return { __date: val.toISOString() };
        if (typeof val === 'object' && typeof (val as { toDate?: unknown }).toDate === 'function') {
            return { __date: (val as { toDate: () => Date }).toDate().toISOString() };
        }
        if (Array.isArray(val)) {
            return val.filter(v => v !== undefined).map(normalize);
        }
        if (typeof val === 'object') {
            const out: Record<string, unknown> = {};
            for (const key of Object.keys(val as Record<string, unknown>).sort()) {
                if (key === 'cachedThumbnail') continue;
                const v = (val as Record<string, unknown>)[key];
                if (v !== undefined) out[key] = normalize(v);
            }
            return out;
        }
        return val;
    };
    return JSON.stringify({ position, row: normalize(row) });
}

/** Build a snapshot map from an ordered array of rows (as loaded from Firestore). */
export function buildRowSnapshot<T extends PositionedRow>(rows: readonly T[]): RowSnapshotMap {
    const map: RowSnapshotMap = new Map();
    for (let i = 0; i < rows.length; i++) {
        map.set(rows[i].id, fingerprintRow(rows[i], i));
    }
    return map;
}

/**
 * Compute the minimal set of subcollection upserts and deletes needed to bring
 * Firestore from `previous` (undefined for unmigrated/unloaded campaigns) to `nextRows`.
 */
export function diffRows<T extends PositionedRow>(
    previous: RowSnapshotMap | undefined,
    nextRows: readonly T[],
): RowDiff<T> {
    const nextSnapshot: RowSnapshotMap = new Map();
    const upserts: Array<{ row: T; position: number }> = [];
    let publishedRowCount = 0;

    for (let position = 0; position < nextRows.length; position++) {
        const row = nextRows[position];
        if (row.lastPublishedAt) publishedRowCount++;
        const fp = fingerprintRow(row, position);
        nextSnapshot.set(row.id, fp);
        if (!previous || previous.get(row.id) !== fp) {
            upserts.push({ row, position });
        }
    }

    const deletes: string[] = [];
    if (previous) {
        for (const oldId of previous.keys()) {
            if (!nextSnapshot.has(oldId)) {
                deletes.push(oldId);
            }
        }
    }

    return {
        upserts,
        deletes,
        nextSnapshot,
        rowCount: nextRows.length,
        publishedRowCount,
    };
}

/** Split an array into chunks of at most `size` items (used for Firestore 500-op writeBatch limits). */
export function chunkOps<T>(items: readonly T[], size = 450): T[][] {
    const chunks: T[][] = [];
    for (let i = 0; i < items.length; i += size) {
        chunks.push(items.slice(i, i + size));
    }
    return chunks;
}
