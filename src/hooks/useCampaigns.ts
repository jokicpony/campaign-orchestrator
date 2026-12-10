'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { useAuth } from '@/components/AuthContext';
import {
    getCampaign,
    listAllCampaigns,
    createCampaign,
    updateCampaign as updateCampaignInFirestore,
    deleteCampaign as deleteCampaignInFirestore,
    acquireLock,
    releaseLock,
    refreshLock,
    markCampaignOpened,
    setCampaignPosition,
} from '@/lib/firebase';
import { Campaign } from '@/types';
import { authedFetch } from '@/lib/api/authedFetch';

// ============================================
// Types
// ============================================

interface UseCampaignsReturn {
    // Data
    campaigns: Campaign[];          // Active campaigns only
    archivedCampaigns: Campaign[];  // Archived campaigns
    activeCampaign: Campaign | null;
    activeCampaignId: string | null;

    // Loading states
    loading: boolean;
    /** True while a subcollection campaign's rows are being fetched for the first time on tab switch. */
    activeCampaignLoading: boolean;
    saving: boolean;
    error: string | null;

    // Lock state
    isLocked: boolean;
    lockedBy: string | null;

    // Actions
    selectCampaign: (id: string) => Promise<void>;
    addCampaign: (name?: string) => Promise<Campaign | null>;
    closeCampaign: (id: string) => Promise<void>;
    archiveCampaign: (id: string) => Promise<void>;
    restoreCampaign: (id: string) => Promise<void>;
    renameCampaign: (id: string, newName: string) => Promise<void>;
    updateCampaign: (updates: Partial<Campaign>, targetCampaignId?: string) => Promise<boolean>;
    waitForPendingSaves: () => Promise<void>;
    reorderCampaigns: (reorderedCampaigns: Campaign[]) => Promise<void>;

    // Refresh
    refreshCampaigns: () => Promise<void>;
}

// The campaign you last had open, per browser, so a reload reopens it.
// Storage can be missing or blocked (private windows); then the first tab opens.
const LAST_CAMPAIGN_KEY = 'mco_last_campaign';

function readLastCampaign(): string | null {
    try {
        return window.localStorage.getItem(LAST_CAMPAIGN_KEY);
    } catch {
        return null;
    }
}

function rememberCampaign(id: string): void {
    try {
        window.localStorage.setItem(LAST_CAMPAIGN_KEY, id);
    } catch {
        // Not remembered; nothing else depends on it.
    }
}

// ============================================
// Hook
// ============================================

export function useCampaigns(): UseCampaignsReturn {
    const { user } = useAuth();

    // State
    const [campaigns, setCampaigns] = useState<Campaign[]>([]);
    const [activeCampaignId, setActiveCampaignId] = useState<string | null>(null);
    const [loading, setLoading] = useState(true);
    const [activeCampaignLoading, setActiveCampaignLoading] = useState(false);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [isLocked, setIsLocked] = useState(false);
    const [lockedBy, setLockedBy] = useState<string | null>(null);

    // Refs for lock management
    const lockRefreshInterval = useRef<NodeJS.Timeout | null>(null);
    // Monotonic token incremented on every tab switch, release, or unmount so
    // stale async lock/fetch responses can never overwrite or leak intervals.
    const lockSessionRef = useRef(0);
    // Only the campaign id this client actually locked — prevents a viewer of
    // a teammate's locked campaign from clearing their lock when switching tabs.
    const heldLockIdRef = useRef<string | null>(null);
    const activeCampaignIdRef = useRef<string | null>(null);
    useEffect(() => { activeCampaignIdRef.current = activeCampaignId; }, [activeCampaignId]);

    // Save queue refs — prevents overlapping Firestore writes
    const saveDrainPromiseRef = useRef<Promise<void> | null>(null);
    // Pending updates per campaign id, so a save that's retried or still in
    // flight after you switch campaigns lands in the campaign it came from.
    const pendingQueueRef = useRef<Map<string, Partial<Campaign>>>(new Map());
    // Deleted campaign IDs — prevents retrying writes against a deleted doc
    const deletedIdsRef = useRef<Set<string>>(new Set());
    // Campaign IDs whose rows have already been loaded into `campaigns` state
    const hydratedRowIdsRef = useRef<Set<string>>(new Set());
    // Debounced reorder persistence + last known Firestore positions
    const reorderTimeoutRef = useRef<NodeJS.Timeout | null>(null);
    const persistedPositionsRef = useRef<Map<string, number>>(new Map());

    // Get active campaign (only non-archived)
    const activeCampaigns = campaigns.filter(c => c.archiveStatus !== 'archived');
    const archivedCampaigns = campaigns.filter(c => c.archiveStatus === 'archived');
    const activeCampaign = activeCampaigns.find(c => c.id === activeCampaignId) || null;

    // ============================================
    // Lock Management
    // ============================================

    const clearLockRefresh = useCallback(() => {
        if (lockRefreshInterval.current) {
            clearInterval(lockRefreshInterval.current);
            lockRefreshInterval.current = null;
        }
    }, []);

    const tryAcquireLock = useCallback(async (campaignId: string, expectedSession?: number) => {
        if (!user) return false;
        const session = expectedSession ?? ++lockSessionRef.current;
        clearLockRefresh();
        try {
            const result = await acquireLock(campaignId, user.uid, user.displayName || undefined);
            // Ignore stale result if the user already switched away or another lock attempt started
            if (session !== lockSessionRef.current || (activeCampaignIdRef.current && activeCampaignIdRef.current !== campaignId)) {
                if (result.success) {
                    releaseLock(campaignId, user.uid).catch(() => {});
                }
                return false;
            }
            if (result.success) {
                clearLockRefresh();
                heldLockIdRef.current = campaignId;
                setIsLocked(false);
                setLockedBy(null);

                lockRefreshInterval.current = setInterval(async () => {
                    if (session !== lockSessionRef.current) {
                        clearLockRefresh();
                        return;
                    }
                    try {
                        const stillHeld = await refreshLock(campaignId, user.uid);
                        if (!stillHeld && heldLockIdRef.current === campaignId && session === lockSessionRef.current) {
                            heldLockIdRef.current = null;
                            clearLockRefresh();
                            setIsLocked(true);
                            setLockedBy('Another user');
                        }
                    } catch (err) {
                        console.error('Failed to refresh lock:', err);
                    }
                }, 2 * 60 * 1000);

                return true;
            } else {
                heldLockIdRef.current = null;
                setIsLocked(true);
                setLockedBy(result.lockedByName || result.lockedBy || 'Another user');
                return false;
            }
        } catch (err) {
            console.error('Failed to acquire lock:', err);
            return false;
        }
    }, [user, clearLockRefresh]);

    const releaseCurrentLock = useCallback(async (bumpSession = true) => {
        if (bumpSession) lockSessionRef.current += 1;
        clearLockRefresh();
        const heldId = heldLockIdRef.current;
        heldLockIdRef.current = null;
        if (heldId && user) {
            try {
                await releaseLock(heldId, user.uid);
            } catch (err) {
                console.error('Failed to release lock:', err);
            }
        }
        setIsLocked(false);
        setLockedBy(null);
    }, [user, clearLockRefresh]);

    // Release lock timer and pending reorder timer on unmount
    useEffect(() => {
        return () => {
            lockSessionRef.current += 1;
            clearLockRefresh();
            if (reorderTimeoutRef.current) {
                clearTimeout(reorderTimeoutRef.current);
                reorderTimeoutRef.current = null;
            }
        };
    }, [clearLockRefresh]);

    // ============================================
    // Load Campaigns
    // ============================================

    const refreshCampaigns = useCallback(async (): Promise<string | null> => {
        if (!user) {
            hydratedRowIdsRef.current.clear();
            setCampaigns([]);
            setActiveCampaignId(null);
            setActiveCampaignLoading(false);
            setIsLocked(false);
            setLockedBy(null);
            setLoading(false);
            return null;
        }

        try {
            setError(null);
            const loadedCampaigns = await listAllCampaigns();
            persistedPositionsRef.current = new Map(
                loadedCampaigns
                    .filter(c => typeof c.position === 'number')
                    .map(c => [c.id, c.position as number])
            );

            // Legacy campaigns already carry their rows on the parent doc.
            for (const c of loadedCampaigns) {
                if (c.rowsStorage !== 'subcollection') {
                    hydratedRowIdsRef.current.add(c.id);
                }
            }

            // Open a campaign that has a tab: the one already open, else the one
            // you last had open, else the first. Archived campaigns have no tab,
            // so picking one left the page on "Select a campaign".
            const open = loadedCampaigns.filter(c => c.archiveStatus !== 'archived');
            const current = activeCampaignIdRef.current;
            const hasTab = (id: string | null) => !!id && open.some(c => c.id === id);
            const chosen = hasTab(current)
                ? current!
                : (hasTab(readLastCampaign()) ? readLastCampaign()! : open[0]?.id ?? null);

            // Hydrate the chosen campaign's subcollection rows before rendering it
            // so the active tab never flashes an empty rows[] array.
            let hydratedChosen: Campaign | null = null;
            if (chosen) {
                const chosenMeta = loadedCampaigns.find(c => c.id === chosen);
                if (chosenMeta?.rowsStorage === 'subcollection') {
                    hydratedChosen = await getCampaign(chosen).catch(err => {
                        console.error('Failed to hydrate initial campaign rows:', err);
                        return null;
                    });
                    if (hydratedChosen) {
                        hydratedRowIdsRef.current.add(chosen);
                    }
                }
            }

            setCampaigns(prev => {
                const prevById = new Map(prev.map(c => [c.id, c]));
                return loadedCampaigns.map(c => {
                    if (hydratedChosen && c.id === hydratedChosen.id) return hydratedChosen;
                    // Preserve already-hydrated rows for migrated tabs across background refreshes
                    if (c.rowsStorage === 'subcollection' && hydratedRowIdsRef.current.has(c.id)) {
                        const existing = prevById.get(c.id);
                        if (existing) return { ...c, rows: existing.rows };
                    }
                    return c;
                });
            });

            setActiveCampaignId(chosen);
            activeCampaignIdRef.current = chosen;
            return chosen;
        } catch (err) {
            console.error('Failed to load campaigns:', err);
            setError('Failed to load campaigns');
            return null;
        } finally {
            setLoading(false);
        }
    }, [user]);

    // Load campaigns on user change, acquire the initial lock, mark the opened
    // campaign active, and only then run the once-a-day idle campaign cleanup
    // (so reopening an old campaign isn't raced by cleanup).
    useEffect(() => {
        let cancelled = false;
        (async () => {
            const initialId = await refreshCampaigns();
            if (cancelled || !user) return;
            if (initialId) {
                rememberCampaign(initialId);
                await Promise.all([
                    tryAcquireLock(initialId),
                    markCampaignOpened(initialId)
                        .then(() => {
                            if (cancelled) return;
                            const openedAt = new Date();
                            setCampaigns(prev => prev.map(c => (c.id === initialId ? { ...c, lastOpenedAt: openedAt } : c)));
                        })
                        .catch(err => console.error('Failed to mark campaign opened:', err)),
                ]);
            }
            if (cancelled) return;
            authedFetch('/api/campaigns/cleanup', { method: 'POST' })
                .then(res => (res.ok ? res.json() : null))
                .then((body: { deleted?: number } | null) => {
                    if (!cancelled && body?.deleted) refreshCampaigns();
                })
                .catch(() => { /* a later sign-in tries again */ });
        })();
        return () => { cancelled = true; };
    }, [user, refreshCampaigns, tryAcquireLock]);

    // Auto-dismiss error messages after 5 seconds
    useEffect(() => {
        if (error) {
            const timer = setTimeout(() => setError(null), 5000);
            return () => clearTimeout(timer);
        }
    }, [error]);

    const markOpened = useCallback((campaignId: string) => {
        rememberCampaign(campaignId);
        const openedAt = new Date();
        markCampaignOpened(campaignId)
            .then(() => setCampaigns(prev => prev.map(c => (c.id === campaignId ? { ...c, lastOpenedAt: openedAt } : c))))
            .catch(err => console.error('Failed to mark campaign opened:', err));
    }, []);

    // ============================================
    // Campaign Actions
    // ============================================

    const selectCampaign = useCallback(async (id: string) => {
        if (id === activeCampaignIdRef.current) return;
        const session = ++lockSessionRef.current;
        const needsHydration = !hydratedRowIdsRef.current.has(id);
        activeCampaignIdRef.current = id;
        setActiveCampaignId(id);
        setActiveCampaignLoading(needsHydration);
        try {
            await releaseCurrentLock(false);
            if (session !== lockSessionRef.current) return;
            markOpened(id);
            const [fresh] = await Promise.all([
                getCampaign(id).catch(err => {
                    console.error('Failed to refresh selected campaign:', err);
                    return null;
                }),
                tryAcquireLock(id, session),
            ]);
            if (fresh && session === lockSessionRef.current && !pendingQueueRef.current.has(id)) {
                hydratedRowIdsRef.current.add(id);
                setCampaigns(prev => prev.map(c => (c.id === id ? fresh : c)));
            }
        } finally {
            if (session === lockSessionRef.current) {
                setActiveCampaignLoading(false);
            }
        }
    }, [releaseCurrentLock, tryAcquireLock, markOpened]);

    const addCampaign = useCallback(async (name?: string): Promise<Campaign | null> => {
        if (!user) {
            setError('Must be signed in to create campaigns');
            return null;
        }

        try {
            setSaving(true);
            setError(null);

            await releaseCurrentLock();
            const campaignName = name || `Campaign ${campaigns.length + 1}`;
            const newCampaign = await createCampaign(user.uid, campaignName);

            hydratedRowIdsRef.current.add(newCampaign.id);
            setCampaigns(prev => [newCampaign, ...prev]);
            setActiveCampaignId(newCampaign.id);
            activeCampaignIdRef.current = newCampaign.id;
            setActiveCampaignLoading(false);
            rememberCampaign(newCampaign.id);

            await tryAcquireLock(newCampaign.id);

            return newCampaign;
        } catch (err) {
            console.error('Failed to create campaign:', err);
            setError('Failed to create campaign');
            return null;
        } finally {
            setSaving(false);
        }
    }, [user, campaigns.length, releaseCurrentLock, tryAcquireLock]);

    const closeCampaign = useCallback(async (id: string) => {
        if (campaigns.length <= 1) return;
        if (id === activeCampaignId && isLocked) {
            setError('Campaign is locked by another user');
            return;
        }

        try {
            setSaving(true);

            // If closing active campaign, release lock and switch
            if (id === activeCampaignId) {
                const session = ++lockSessionRef.current;
                await releaseCurrentLock(false);
                const remaining = activeCampaigns.filter(c => c.id !== id);
                const nextId = remaining[0]?.id || null;
                setActiveCampaignId(nextId);
                activeCampaignIdRef.current = nextId;
                if (nextId) {
                    const needsHydration = !hydratedRowIdsRef.current.has(nextId);
                    if (needsHydration) setActiveCampaignLoading(true);
                    markOpened(nextId);
                    const [fresh] = await Promise.all([
                        getCampaign(nextId).catch(() => null),
                        tryAcquireLock(nextId, session),
                    ]);
                    if (fresh && session === lockSessionRef.current) {
                        hydratedRowIdsRef.current.add(nextId);
                        setCampaigns(prev => prev.map(c => (c.id === nextId ? fresh : c)));
                    }
                    if (session === lockSessionRef.current) setActiveCampaignLoading(false);
                }
            }

            // Delete from Firestore, and drop any save still queued for it
            deletedIdsRef.current.add(id);
            hydratedRowIdsRef.current.delete(id);
            pendingQueueRef.current.delete(id);
            await deleteCampaignInFirestore(id);

            // Update local state
            setCampaigns(prev => prev.filter(c => c.id !== id));
        } catch (err) {
            console.error('Failed to delete campaign:', err);
            setError('Failed to delete campaign');
        } finally {
            setSaving(false);
        }
    }, [campaigns, activeCampaigns, activeCampaignId, isLocked, releaseCurrentLock, tryAcquireLock, markOpened]);

    const renameCampaign = useCallback(async (id: string, newName: string) => {
        if (id === activeCampaignId && isLocked) {
            setError('Campaign is locked by another user');
            return;
        }
        try {
            setSaving(true);
            await updateCampaignInFirestore(id, { name: newName });

            setCampaigns(prev =>
                prev.map(c => (c.id === id ? { ...c, name: newName } : c))
            );
        } catch (err) {
            console.error('Failed to rename campaign:', err);
            setError('Failed to rename campaign');
        } finally {
            setSaving(false);
        }
    }, [activeCampaignId, isLocked]);

    // Resolves true once this campaign has nothing left to write, false when
    // the write was refused (locked) or failed and is still queued for a retry.
    const updateCampaign = useCallback(async (updates: Partial<Campaign>, targetCampaignId?: string): Promise<boolean> => {
        const targetId = targetCampaignId ?? activeCampaignIdRef.current;
        if (!targetId) return false;
        if (deletedIdsRef.current.has(targetId)) return false;
        if (targetId === activeCampaignIdRef.current && isLocked) {
            setError('Campaign is locked by another user');
            return false;
        }

        // Merge new updates into this campaign's pending batch
        const queue = pendingQueueRef.current;
        queue.set(targetId, { ...queue.get(targetId), ...updates });

        // If a drain loop is already running, await it (it will pick up our batch).
        // If our batch is still queued after it finishes (e.g. arrived right as it exited),
        // fall through to drain once rather than stranding the edit.
        const activeDrain = saveDrainPromiseRef.current;
        if (activeDrain) {
            await activeDrain;
            if (!queue.has(targetId) || saveDrainPromiseRef.current !== null) {
                return !queue.has(targetId);
            }
        }

        // Drain the queue one campaign's batch at a time. A batch that fails stays
        // queued for the next change and doesn't hold up the other campaigns.
        const drain = (async () => {
            const failed = new Set<string>();
            try {
                for (;;) {
                    const id = [...queue.keys()].find(k => !failed.has(k));
                    if (!id) break;
                    const batch = queue.get(id)!;
                    queue.delete(id);
                    if (deletedIdsRef.current.has(id)) continue;

                    try {
                        setSaving(true);
                        await updateCampaignInFirestore(id, batch);
                        setCampaigns(prev =>
                            prev.map(c => {
                                if (c.id !== id) return c;
                                const nextRows = batch.rows ?? c.rows;
                                return {
                                    ...c,
                                    ...batch,
                                    ...(batch.rows !== undefined ? {
                                        rowsStorage: 'subcollection' as const,
                                        rowCount: nextRows.length,
                                        publishedRowCount: nextRows.filter(r => r.lastPublishedAt).length,
                                    } : {}),
                                    updatedAt: new Date(),
                                };
                            })
                        );
                    } catch (err) {
                        const code = (err as { code?: string } | null)?.code;
                        if (code === 'not-found' || deletedIdsRef.current.has(id)) {
                            // Campaign was deleted remotely or locally — drop the orphaned batch
                            deletedIdsRef.current.add(id);
                            queue.delete(id);
                            console.warn(`Dropped queued save for deleted campaign ${id}`);
                        } else {
                            queue.set(id, { ...batch, ...queue.get(id) });
                            failed.add(id);
                            console.error('Failed to update campaign:', err);
                            setError('Save failed — retrying on next change');
                        }
                    }
                }
            } finally {
                setSaving(false);
            }
        })();

        saveDrainPromiseRef.current = drain;
        try {
            await drain;
        } finally {
            saveDrainPromiseRef.current = null;
        }
        return !queue.has(targetId);
    }, [isLocked]);

    const waitForPendingSaves = useCallback(async () => {
        while (saveDrainPromiseRef.current) {
            await saveDrainPromiseRef.current;
        }
    }, []);

    // Reorder active campaigns (preserving archived campaigns and debouncing Firestore writes)
    const reorderCampaigns = useCallback(async (reorderedCampaigns: Campaign[]) => {
        setCampaigns(prev => {
            const archived = prev.filter(c => c.archiveStatus === 'archived');
            const updatedActive = reorderedCampaigns.map((c, index) => ({ ...c, position: index }));
            return [...updatedActive, ...archived];
        });

        if (reorderTimeoutRef.current) {
            clearTimeout(reorderTimeoutRef.current);
        }
        reorderTimeoutRef.current = setTimeout(async () => {
            reorderTimeoutRef.current = null;
            const changed = reorderedCampaigns
                .map((campaign, index) => ({ id: campaign.id, index }))
                .filter(({ id, index }) => persistedPositionsRef.current.get(id) !== index);
            if (changed.length === 0) return;
            try {
                await Promise.all(
                    changed.map(async ({ id, index }) => {
                        await setCampaignPosition(id, index);
                        persistedPositionsRef.current.set(id, index);
                    })
                );
            } catch (err) {
                console.error('Failed to persist campaign order:', err);
            }
        }, 500);
    }, []);

    // Archive a campaign
    const archiveCampaign = useCallback(async (id: string) => {
        if (id === activeCampaignId && isLocked) {
            setError('Campaign is locked by another user');
            return;
        }
        try {
            setSaving(true);

            // If archiving active campaign, release lock and switch to another
            if (id === activeCampaignId) {
                const session = ++lockSessionRef.current;
                await releaseCurrentLock(false);
                const remaining = activeCampaigns.filter(c => c.id !== id);
                const nextId = remaining[0]?.id || null;
                setActiveCampaignId(nextId);
                activeCampaignIdRef.current = nextId;
                if (nextId) {
                    const needsHydration = !hydratedRowIdsRef.current.has(nextId);
                    if (needsHydration) setActiveCampaignLoading(true);
                    markOpened(nextId);
                    const [fresh] = await Promise.all([
                        getCampaign(nextId).catch(() => null),
                        tryAcquireLock(nextId, session),
                    ]);
                    if (fresh && session === lockSessionRef.current) {
                        hydratedRowIdsRef.current.add(nextId);
                        setCampaigns(prev => prev.map(c => (c.id === nextId ? fresh : c)));
                    }
                    if (session === lockSessionRef.current) setActiveCampaignLoading(false);
                }
            }

            await updateCampaignInFirestore(id, {
                archiveStatus: 'archived',
                archivedAt: new Date().toISOString(),
            });

            setCampaigns(prev =>
                prev.map(c =>
                    c.id === id
                        ? { ...c, archiveStatus: 'archived' as const, archivedAt: new Date().toISOString(), updatedAt: new Date() }
                        : c
                )
            );
        } catch (err) {
            console.error('Failed to archive campaign:', err);
            setError('Failed to archive campaign');
        } finally {
            setSaving(false);
        }
    }, [activeCampaignId, activeCampaigns, isLocked, releaseCurrentLock, tryAcquireLock, markOpened]);

    // Restore an archived campaign
    const restoreCampaign = useCallback(async (id: string) => {
        try {
            setSaving(true);
            await updateCampaignInFirestore(id, {
                archiveStatus: 'active',
            });
            setCampaigns(prev =>
                prev.map(c =>
                    c.id === id
                        ? { ...c, archiveStatus: 'active' as const, archivedAt: undefined, updatedAt: new Date() }
                        : c
                )
            );
        } catch (err) {
            console.error('Failed to restore campaign:', err);
            setError('Failed to restore campaign');
        } finally {
            setSaving(false);
        }
    }, []);

    const refreshCampaignsVoid = useCallback(async () => {
        await refreshCampaigns();
    }, [refreshCampaigns]);

    return {
        campaigns: activeCampaigns,
        archivedCampaigns,
        activeCampaign,
        activeCampaignId,
        loading,
        activeCampaignLoading,
        saving,
        error,
        isLocked,
        lockedBy,
        selectCampaign,
        addCampaign,
        closeCampaign,
        archiveCampaign,
        restoreCampaign,
        renameCampaign,
        updateCampaign,
        waitForPendingSaves,
        reorderCampaigns,
        refreshCampaigns: refreshCampaignsVoid,
    };
}
