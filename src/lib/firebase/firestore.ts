import {
    doc,
    getDoc,
    setDoc,
    updateDoc,
    deleteDoc,
    collection,
    query,
    getDocs,
    orderBy,
    runTransaction,
    serverTimestamp,
    Timestamp,
} from 'firebase/firestore';
import { db } from './config';
import { Campaign, CampaignBrief, GlobalPromptSettings, DEFAULT_GLOBAL_SETTINGS, mergeAdTypes } from '@/types';
import { retireFlexible } from '@/types/ad-types';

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

/** A campaign as the app uses it: dates restored, and retired Flexible rows opened as Multi-Media. */
function campaignFromDoc(data: Record<string, unknown>, id: string): Campaign {
    const campaign = fromFirestoreData<Campaign>(data);
    return { ...campaign, id, rows: (campaign.rows ?? []).map(retireFlexible) };
}

export async function getCampaign(campaignId: string): Promise<Campaign | null> {
    const docRef = doc(db, 'campaigns', campaignId);
    const docSnap = await getDoc(docRef);

    if (!docSnap.exists()) {
        return null;
    }

    return campaignFromDoc(docSnap.data(), docSnap.id);
}

export async function createCampaign(userId: string, name: string): Promise<Campaign> {
    const defaultBrief: CampaignBrief = {
        keyMessages: '',
        driveFolderUrl: null,
        contextLinks: [],
        contextPages: [],
    };

    const newCampaign: Omit<Campaign, 'id'> = {
        name,
        status: 'draft',
        rows: [],
        palette: {
            historical: [],
            active: [],
        },
        brief: defaultBrief,
        createdAt: new Date(),
        updatedAt: new Date(),
    };

    // Add Firestore-specific fields for shared workspace
    const firestoreData = {
        ...toFirestoreData(newCampaign),
        createdBy: userId,  // Who created it (for attribution, not access control)
        lockedBy: null,
        lockedAt: null,
        metaAdAccountId: null,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
    };

    const docRef = doc(campaignsCollection);
    await setDoc(docRef, firestoreData);

    return {
        ...newCampaign,
        id: docRef.id,
    };
}

// Strip runtime-only cachedThumbnail from Asset objects before persisting.
// These are base64 data URLs (30-100KB each) that get re-fetched from Google Drive on load.
export function stripCachedThumbnails<T>(data: T): T {
    if (data === null || data === undefined) return data;
    if (data instanceof Date || data instanceof Timestamp) return data;
    if (Array.isArray(data)) {
        return data.map(item => stripCachedThumbnails(item)) as unknown as T;
    }
    if (typeof data === 'object') {
        const result: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
            // Skip cachedThumbnail — it's runtime-only cache
            if (key === 'cachedThumbnail') continue;
            result[key] = stripCachedThumbnails(value);
        }
        return result as T;
    }
    return data;
}

export async function updateCampaign(
    campaignId: string,
    updates: Partial<Campaign>
): Promise<void> {
    const docRef = doc(db, 'campaigns', campaignId);

    // Strip runtime-only cachedThumbnail data before persisting
    // These base64 strings can be 30-100KB each and are re-fetched from Drive on load
    const sanitized = stripCachedThumbnails(updates);

    const firestoreUpdates = {
        ...toFirestoreData(sanitized),
        updatedAt: serverTimestamp(),
    };

    await updateDoc(docRef, firestoreUpdates);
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
    await deleteDoc(docRef);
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
