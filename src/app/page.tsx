'use client';

import React, { useState, useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { Campaign, AdRow } from '@/types';
import { useAuth } from '@/components/AuthContext';
import { useCampaigns, useGlobalSettings } from '@/hooks';
import { useThumbnailResolver } from '@/hooks/useThumbnailResolver';
import { CampaignTabs } from '@/components/CampaignTabs';
import { BuildMode } from '@/components/BuildMode';
import { ReviewMode } from '@/components/ReviewMode';
import { SettingsModal, type SettingsTabId } from '@/components/Settings';
import { LogIn, Loader2 } from 'lucide-react';

export default function Home() {
  const { user, loading: authLoading, signInWithGoogle } = useAuth();
  const {
    campaigns,
    activeCampaign,
    activeCampaignId,
    loading: campaignsLoading,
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
    archivedCampaigns,
    renameCampaign,
    updateCampaign,
    waitForPendingSaves,
    reorderCampaigns,
  } = useCampaigns();

  // Global settings (shared across all campaigns)
  const { settings: globalSettings, update: updateGlobalSettings, reload: reloadGlobalSettings, loading: settingsLoading } = useGlobalSettings();

  const [mode, setMode] = useState<'build' | 'review'>('build');
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTabId>('connections');

  // Local optimistic campaign state + campaign-bound debounced save refs
  const [localCampaignState, setLocalCampaignState] = useState<Campaign | null>(null);
  const [hasPendingEdits, setHasPendingEdits] = useState(false);
  const localCampaignRef = useRef<Campaign | null>(null);
  const saveTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const pendingCampaignIdRef = useRef<string | null>(null);
  const pendingUpdatesRef = useRef<Partial<Campaign>>({});
  const hasPendingEditsRef = useRef(false); // edits waiting on the debounce
  const savesInFlightRef = useRef(0);       // saves handed to Firestore, not landed yet
  const saveFailedRef = useRef(false);      // the last save is still queued for a retry

  // Sync local state when switching campaigns, or when the active campaign
  // refreshes from Firestore and every local edit has landed. While edits are
  // waiting or a save is in flight (`hasPendingEdits`), local state is the
  // truth: the copy coming back from an earlier save is older than the screen,
  // and taking it dropped edits made in between (published marks, Dec 2026).
  const currentCampaign = activeCampaign ?? null;
  const [prevActiveCampaign, setPrevActiveCampaign] = useState<Campaign | null>(null);
  if (currentCampaign !== prevActiveCampaign) {
    const switchedCampaign = currentCampaign?.id !== prevActiveCampaign?.id;
    if (switchedCampaign || !hasPendingEdits) {
      setPrevActiveCampaign(currentCampaign);
      setLocalCampaignState(currentCampaign);
    }
  }
  useEffect(() => {
    // Switching campaigns clears any failed-save latch from the previous campaign
    // so live updates on the newly opened campaign aren't stuck behind it.
    saveFailedRef.current = false;
    if (savesInFlightRef.current === 0 && !hasPendingEditsRef.current) {
      setHasPendingEdits(false);
    }
  }, [activeCampaignId]);
  useLayoutEffect(() => {
    localCampaignRef.current = localCampaignState;
  }, [localCampaignState]);

  // Save edits still waiting on the debounce right now and await the write.
  // `hasPendingEdits` only clears once every save handed off here has landed.
  const flushPendingSave = useCallback(async () => {
    if (saveTimeoutRef.current) {
      clearTimeout(saveTimeoutRef.current);
      saveTimeoutRef.current = null;
    }
    const targetId = pendingCampaignIdRef.current;
    const pending = pendingUpdatesRef.current;
    pendingCampaignIdRef.current = null;
    pendingUpdatesRef.current = {};
    hasPendingEditsRef.current = false;
    if (targetId && Object.keys(pending).length > 0) {
      savesInFlightRef.current += 1;
      try {
        saveFailedRef.current = !(await updateCampaign(pending, targetId));
      } catch {
        saveFailedRef.current = true;
      } finally {
        savesInFlightRef.current -= 1;
      }
    } else if (savesInFlightRef.current > 0) {
      await waitForPendingSaves();
    }
    if (savesInFlightRef.current === 0 && !hasPendingEditsRef.current && !saveFailedRef.current) {
      setHasPendingEdits(false);
    }
  }, [updateCampaign, waitForPendingSaves]);

  // Debounced save to Firestore bound to a specific campaign ID.
  const debouncedSave = useCallback((campaignId: string, updates: Partial<Campaign>) => {
    // If a different campaign still had a pending batch, flush it to its own id first.
    if (pendingCampaignIdRef.current && pendingCampaignIdRef.current !== campaignId) {
      void flushPendingSave();
    }
    pendingCampaignIdRef.current = campaignId;
    pendingUpdatesRef.current = { ...pendingUpdatesRef.current, ...updates };
    hasPendingEditsRef.current = true;
    setHasPendingEdits(true);

    if (saveTimeoutRef.current) {
      clearTimeout(saveTimeoutRef.current);
    }
    saveTimeoutRef.current = setTimeout(() => void flushPendingSave(), 3000);
  }, [flushPendingSave]);

  // Resolve permanent thumbnail URLs for row assets loaded from Firestore.
  // Patches only the resolved URLs onto the latest rows for that exact campaignId.
  const handleThumbnailsResolved = useCallback((campaignId: string, urlByDriveFileId: Record<string, string>) => {
    if (isLocked && campaignId === activeCampaignId) return;
    const current = localCampaignRef.current;
    if (!current || current.id !== campaignId) return;
    let changed = false;
    const patchedRows = current.rows.map(row => {
      if (!row.assets?.length) return row;
      let rowChanged = false;
      const assets = row.assets.map(asset => {
        if (asset.permanentThumbnailUrl || !asset.driveFileId) return asset;
        const resolved = urlByDriveFileId[asset.driveFileId];
        if (!resolved) return asset;
        rowChanged = true;
        changed = true;
        return { ...asset, permanentThumbnailUrl: resolved };
      });
      return rowChanged ? { ...row, assets } : row;
    });
    if (!changed) return;
    const next = { ...current, rows: patchedRows };
    localCampaignRef.current = next;
    setLocalCampaignState(next);
    // Through the same tracked save as every other edit, so it merges with
    // (never races) rows still waiting on the debounce.
    debouncedSave(campaignId, { rows: patchedRows });
    void flushPendingSave();
  }, [activeCampaignId, isLocked, debouncedSave, flushPendingSave]);

  useThumbnailResolver(activeCampaignLoading ? null : localCampaignState, handleThumbnailsResolved);

  // Handle campaign updates bound to a specific campaign ID (prevents late async
  // callbacks from an unmounted campaign tab from overwriting another campaign).
  const handleUpdateCampaignFor = useCallback((campaignId: string, updates: Partial<Campaign>) => {
    if (isLocked && campaignId === activeCampaignId) {
      void updateCampaign(updates, campaignId); // triggers the lock error banner
      return;
    }
    const current = localCampaignRef.current;
    if (current && current.id === campaignId) {
      const next = { ...current, ...updates, updatedAt: new Date() };
      localCampaignRef.current = next;
      setLocalCampaignState(next);
    }
    debouncedSave(campaignId, updates);
  }, [activeCampaignId, isLocked, debouncedSave, updateCampaign]);

  // Closing or reloading the tab while edits are queued, in flight, or failed
  // would drop them: flush now and let the browser ask "Leave site?".
  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!hasPendingEditsRef.current && savesInFlightRef.current === 0 && !saveFailedRef.current) return;
      if (hasPendingEditsRef.current) void flushPendingSave();
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [flushPendingSave]);

  const handleSelectCampaign = useCallback(async (id: string) => {
    await flushPendingSave();
    await selectCampaign(id);
  }, [selectCampaign, flushPendingSave]);

  const handleAddCampaign = useCallback(async () => {
    await flushPendingSave();
    await addCampaign();
  }, [addCampaign, flushPendingSave]);

  const handleCloseCampaign = useCallback(async (id: string) => {
    await flushPendingSave();
    await closeCampaign(id);
  }, [closeCampaign, flushPendingSave]);

  const handleArchiveCampaign = useCallback(async (id: string) => {
    await flushPendingSave();
    await archiveCampaign(id);
  }, [archiveCampaign, flushPendingSave]);

  const handleRenameCampaign = useCallback(async (id: string, newName: string) => {
    await renameCampaign(id, newName);
  }, [renameCampaign]);

  const handleOpenSettings = useCallback((tab: SettingsTabId = 'connections') => {
    setSettingsTab(tab);
    setIsSettingsOpen(true);
    reloadGlobalSettings();
  }, [reloadGlobalSettings]);

  const handleOpenCopywriterSettings = useCallback(() => {
    handleOpenSettings('brand');
  }, [handleOpenSettings]);

  // Handle row updates for review mode (status, comments) — computes next rows
  // outside setState so React StrictMode never double-fires debouncedSave.
  const handleUpdateRow = useCallback((rowId: string, updates: Partial<AdRow>) => {
    const current = localCampaignRef.current;
    if (!current) return;
    if (isLocked && current.id === activeCampaignId) {
      void updateCampaign({ rows: current.rows }, current.id);
      return;
    }
    const updatedRows = current.rows.map(row =>
      row.id === rowId ? { ...row, ...updates } : row
    );
    const next = { ...current, rows: updatedRows, updatedAt: new Date() };
    localCampaignRef.current = next;
    setLocalCampaignState(next);
    debouncedSave(current.id, { rows: updatedRows });
  }, [activeCampaignId, isLocked, debouncedSave, updateCampaign]);

  // Several rows at once (publish results). `saveNow` writes straight away
  // instead of waiting out the 3 s debounce.
  const handleUpdateRows = useCallback((updatesById: Record<string, Partial<AdRow>>, opts?: { saveNow?: boolean }) => {
    const current = localCampaignRef.current;
    if (!current || isLocked) return;
    const updatedRows = current.rows.map(row =>
      updatesById[row.id] ? { ...row, ...updatesById[row.id] } : row
    );
    const next = { ...current, rows: updatedRows, updatedAt: new Date() };
    localCampaignRef.current = next;
    setLocalCampaignState(next);
    debouncedSave(current.id, { rows: updatedRows });
    if (opts?.saveNow) {
      void flushPendingSave();
    }
  }, [isLocked, debouncedSave, flushPendingSave]);

  // Use local state for display (more responsive), fall back to Firestore state
  const displayCampaign = localCampaignState || activeCampaign;
  const displayCampaignId = displayCampaign?.id ?? null;
  const handleUpdateDisplayCampaign = useCallback((updates: Partial<Campaign>) => {
    if (!displayCampaignId) return;
    handleUpdateCampaignFor(displayCampaignId, updates);
  }, [displayCampaignId, handleUpdateCampaignFor]);

  // Show sign-in screen if not authenticated
  if (authLoading || settingsLoading) {
    return (
      <div className="flex flex-col items-center justify-center h-screen bg-background gap-4">
        <Loader2 className="w-8 h-8 animate-spin text-accent-primary" />
        <p className="text-foreground-muted">Loading...</p>
      </div>
    );
  }

  if (!user) {
    return (
      <div className="flex flex-col items-center justify-center h-screen bg-background gap-6">
        <div className="text-center">
          <img
            src="/logo.png"
            alt="Campaign Orchestrator"
            className="w-24 h-24 rounded-2xl mx-auto mb-4 shadow-lg"
          />
          <h1 className="text-2xl font-bold mb-2">Campaign Orchestrator</h1>
          <p className="text-foreground-muted mb-6">The Headless CMS for Ad Production</p>
        </div>
        <button
          onClick={signInWithGoogle}
          className="flex items-center gap-3 px-6 py-3 rounded-xl bg-accent-primary hover:bg-accent-primary/90 text-white font-medium transition-colors shadow-lg"
        >
          <LogIn className="w-5 h-5" />
          Sign in with Google
        </button>
      </div>
    );
  }

  // Show loading while campaigns load
  if (campaignsLoading) {
    return (
      <div className="flex flex-col items-center justify-center h-screen bg-background gap-4">
        <Loader2 className="w-8 h-8 animate-spin text-accent-primary" />
        <p className="text-foreground-muted">Loading campaigns...</p>
      </div>
    );
  }

  // For the copywriter's "Copy from campaign"
  const otherCampaigns = campaigns
    .filter(c => c.id !== displayCampaign?.id)
    .map(c => ({ id: c.id, name: c.name, brief: c.brief }));

  return (
    <div className="flex flex-col h-screen bg-background">
      {/* Error banner */}
      {error && (
        <div className="bg-red-500/10 border-b border-red-500/30 px-4 py-2 text-red-400 text-sm">
          {error}
        </div>
      )}

      {/* Lock banner */}
      {isLocked && lockedBy && (
        <div className="bg-amber-500/10 border-b border-amber-500/30 px-4 py-2 text-amber-400 text-sm flex items-center gap-2">
          <span className="w-2 h-2 rounded-full bg-amber-400 animate-pulse" />
          This campaign is being edited by {lockedBy}. You can view but not edit.
        </div>
      )}

      {/* Campaign Tabs Header */}
      <CampaignTabs
        campaigns={campaigns}
        activeCampaignId={activeCampaignId || ''}
        onSelectCampaign={handleSelectCampaign}
        onAddCampaign={handleAddCampaign}
        onCloseCampaign={handleCloseCampaign}
        onArchiveCampaign={handleArchiveCampaign}
        onRenameCampaign={handleRenameCampaign}
        onReorderCampaigns={reorderCampaigns}
        mode={mode}
        onToggleMode={() => setMode(mode === 'build' ? 'review' : 'build')}
        onOpenSettings={() => handleOpenSettings('connections')}
        saving={saving}
      />

      {/* Main Content — flex column so both Build and Review fill the viewport cleanly */}
      <main className="flex-1 flex flex-col overflow-hidden min-h-0">
        {campaigns.length === 0 ? (
          <div className="flex flex-col items-center justify-center h-full gap-4">
            <p className="text-foreground-muted">No campaigns yet</p>
            <button
              onClick={handleAddCampaign}
              className="px-4 py-2 rounded-lg bg-accent-primary hover:bg-accent-primary/90 text-white font-medium transition-colors"
            >
              Create Your First Campaign
            </button>
          </div>
        ) : activeCampaignLoading ? (
          <div className="flex flex-col items-center justify-center h-full gap-3">
            <Loader2 className="w-7 h-7 animate-spin text-accent-primary" />
            <p className="text-sm text-foreground-muted">Loading campaign...</p>
          </div>
        ) : mode === 'build' && displayCampaign ? (
          <BuildMode
            key={displayCampaign.id}
            campaign={displayCampaign}
            onUpdateCampaign={handleUpdateDisplayCampaign}
            globalSettings={globalSettings}
            otherCampaigns={otherCampaigns}
            onOpenCopywriterSettings={handleOpenCopywriterSettings}
          />
        ) : mode === 'review' && displayCampaign ? (
          <ReviewMode
            key={displayCampaign.id}
            campaign={displayCampaign}
            onUpdateRow={handleUpdateRow}
            onUpdateRows={handleUpdateRows}
            globalSettings={globalSettings}
            shortcutsDisabled={isSettingsOpen}
            publishLocked={isLocked}
          />
        ) : (
          <div className="flex items-center justify-center h-full text-foreground-muted">
            Select a campaign
          </div>
        )}
      </main>
      {/* Settings Modal */}
      <SettingsModal
        isOpen={isSettingsOpen}
        onClose={() => setIsSettingsOpen(false)}
        initialTab={settingsTab}
        settings={globalSettings}
        onSave={async (settings) => {
          await updateGlobalSettings(settings);
        }}
        archivedCampaigns={archivedCampaigns}
        onRestoreCampaign={restoreCampaign}
        onDeleteCampaign={closeCampaign}
        savingCampaigns={saving}
      />
    </div>
  );
}
