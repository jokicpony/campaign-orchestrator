import { FieldValue } from '@google-cloud/firestore';
import { getServerFirestore } from './gcpFirestore';

/**
 * Server-only store for the Meta long-lived access token, keyed by Firebase uid.
 *
 * The token lives ONLY here — never in the browser, never in a client-readable
 * Firestore doc, never in an API request body. Routes look it up by the verified
 * uid from the caller's Firebase ID token (see verifyAuth). The `serverSecrets`
 * collection is denied to all clients in firestore.rules; only this backend
 * (via Workload Identity) can touch it.
 */

const COLLECTION = 'serverSecrets';

export interface StoredMetaToken {
    accessToken: string;
    expiresAt: string; // ISO 8601
    updatedAt: string; // ISO 8601
}

export async function setMetaToken(
    uid: string,
    accessToken: string,
    expiresAt: string
): Promise<void> {
    const db = getServerFirestore();
    await db.collection(COLLECTION).doc(uid).set(
        {
            meta: {
                accessToken,
                expiresAt,
                updatedAt: new Date().toISOString(),
            } satisfies StoredMetaToken,
        },
        { merge: true }
    );
}

export async function getMetaToken(uid: string): Promise<StoredMetaToken | null> {
    const db = getServerFirestore();
    const snap = await db.collection(COLLECTION).doc(uid).get();
    if (!snap.exists) return null;
    const meta = snap.get('meta') as StoredMetaToken | undefined;
    return meta ?? null;
}

export async function deleteMetaToken(uid: string): Promise<void> {
    const db = getServerFirestore();
    // Delete just the field so the doc can hold other server secrets later.
    await db.collection(COLLECTION).doc(uid).set(
        { meta: FieldValue.delete() },
        { merge: true }
    );
}

/**
 * Write non-secret Meta connection metadata (`users/{uid}/integrations/meta`)
 * directly from the server inside the OAuth callback so the browser never
 * writes an unsigned URL fragment into Firestore. Preserves the user's prior
 * ad-account / Page selection (or the team's default ad account) when still
 * present in the freshly fetched lists.
 */
export async function setMetaConnectionMetadata(
    uid: string,
    connection: {
        tokenExpiresAt: string;
        userId: string;
        userName: string;
        adAccounts: { id: string }[];
        selectedAdAccountId: string | null;
        pages: { id: string }[];
        selectedPageId: string | null;
        connectedAt: string;
    },
): Promise<void> {
    const db = getServerFirestore();
    const docRef = db.collection('users').doc(uid).collection('integrations').doc('meta');

    const [existingSnap, globalSnap] = await Promise.all([
        docRef.get().catch(() => null),
        db.collection('settings').doc('global').get().catch(() => null),
    ]);

    const existing = existingSnap?.exists ? existingSnap.data() : null;
    const globalDefaultAccount = globalSnap?.exists
        ? (globalSnap.get('defaultAdAccountId') as string | undefined)
        : undefined;

    const accountIds = new Set(connection.adAccounts.map(a => a.id));
    const pageIds = new Set(connection.pages.map(p => p.id));

    const prevAccount = typeof existing?.selectedAdAccountId === 'string' ? existing.selectedAdAccountId : null;
    const prevPage = typeof existing?.selectedPageId === 'string' ? existing.selectedPageId : null;

    const selectedAdAccountId =
        (prevAccount && accountIds.has(prevAccount) && prevAccount)
        || (globalDefaultAccount && accountIds.has(globalDefaultAccount) && globalDefaultAccount)
        || connection.selectedAdAccountId;

    const selectedPageId =
        (prevPage && pageIds.has(prevPage) && prevPage)
        || connection.selectedPageId;

    await docRef.set({
        ...connection,
        selectedAdAccountId,
        selectedPageId,
    });
}
