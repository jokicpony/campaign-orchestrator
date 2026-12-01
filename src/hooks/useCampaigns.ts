'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { useAuth } from '@/components/AuthContext';
import {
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
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [isLocked, setIsLocked] = useState(false);
    const [lockedBy, setLockedBy] = useState<string | null>(null);

    // Refs for lock management
    const lockRefreshInterval = useRef<NodeJS.Timeout | null>(null);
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

    const tryAcquireLock = useCallback(async (campaignId: string) => {
        if (!user) return false;
        clearLockRefresh();
        try {
            const result = await acquireLock(campaignId, user.uid, user.displayName || undefined);
            // Ignore stale result if the user already switched away
            if (activeCampaignIdRef.current && activeCampaignIdRef.current !== campaignId) {
                if (result.success) {
                    releaseLock(campaignId, user.uid).catch(() => {});
                }
                return false;
            }
            if (result.success) {
                heldLockIdRef.current = campaignId;
                setIsLocked(false);
                setLockedBy(null);

                lockRefreshInterval.current = setInterval(async () => {
                    try {
                        const stillHeld = await refreshLock(campaignId, user.uid);
                        if (!stillHeld && heldLockIdRef.current === campaignId) {
                            heldLockIdRef.current = null;
                            clearLockRefresh();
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

    const releaseCurrentLock = useCallback(async () => {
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

    // Release lock timer on unmount
    useEffect(() => {
        return () => {
            clearLockRefresh();
        };
    }, [clearLockRefresh]);

    // ============================================
    // Load Campaigns
    // ============================================

    const refreshCampaigns = useCallback(async (): Promise<string | null> => {
        if (!user) {
            setCampaigns([]);
            setActiveCampaignId(null);
            setIsLocked(false);
            setLockedBy(null);
            setLoading(false);
            return null;
        }

        try {
            setError(null);
            const loadedCampaigns = await listAllCampaigns();
            setCampaigns(loadedCampaigns);

            // Open a campaign that has a tab: the one already open, else the one
            // you last had open, else the first. Archived campaigns have no tab,
            // so picking one left the page on "Select a campaign".
            const open = loadedCampaigns.filter(c => c.archiveStatus !== 'archived');
            const current = activeCampaignIdRef.current;
            const hasTab = (id: string | null) => !!id && open.some(c => c.id === id);
            const chosen = hasTab(current)
                ? current!
                : (hasTab(readLastCampaign()) ? readLastCampaign()! : open[0]?.id ?? null);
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
        await releaseCurrentLock();
        setActiveCampaignId(id);
        activeCampaignIdRef.current = id;
        markOpened(id);
        await tryAcquireLock(id);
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

            setCampaigns(prev => [newCampaign, ...prev]);
            setActiveCampaignId(newCampaign.id);
            activeCampaignIdRef.current = newCampaign.id;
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
                await releaseCurrentLock();
                const remaining = activeCampaigns.filter(c => c.id !== id);
                const nextId = remaining[0]?.id || null;
                setActiveCampaignId(nextId);
                activeCampaignIdRef.current = nextId;
                if (nextId) {
                    markOpened(nextId);
                    await tryAcquireLock(nextId);
                }
            }

            // Delete from Firestore, and drop any save still queued for it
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
        if (targetId === activeCampaignIdRef.current && isLocked) {
            setError('Campaign is locked by another user');
            return false;
        }

        // Merge new updates into this campaign's pending batch
        const queue = pendingQueueRef.current;
        queue.set(targetId, { ...queue.get(targetId), ...updates });

        // If a drain loop is already running, await it (it will pick up our batch)
        if (saveDrainPromiseRef.current) {
            await saveDrainPromiseRef.current;
            return !queue.has(targetId);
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

                    try {
                        setSaving(true);
                        await updateCampaignInFirestore(id, batch);
                        setCampaigns(prev =>
                            prev.map(c => (c.id === id ? { ...c, ...batch, updatedAt: new Date() } : c))
                        );
                    } catch (err) {
                        queue.set(id, { ...batch, ...queue.get(id) });
                        failed.add(id);
                        console.error('Failed to update campaign:', err);
                        setError('Save failed — retrying on next change');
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

    // Reorder campaigns (for drag-and-drop tabs)
    const reorderCampaigns = useCallback(async (reorderedCampaigns: Campaign[]) => {
        setCampaigns(reorderedCampaigns);
        try {
            await Promise.all(
                reorderedCampaigns.map((campaign, index) => setCampaignPosition(campaign.id, index))
            );
        } catch (err) {
            console.error('Failed to persist campaign order:', err);
        }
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
                await releaseCurrentLock();
                const remaining = activeCampaigns.filter(c => c.id !== id);
                const nextId = remaining[0]?.id || null;
                setActiveCampaignId(nextId);
                activeCampaignIdRef.current = nextId;
                if (nextId) {
                    markOpened(nextId);
                    await tryAcquireLock(nextId);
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
        reorderCampaigns,
        refreshCampaigns: refreshCampaignsVoid,
    };
}
