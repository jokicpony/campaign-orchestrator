'use client';

import React, { useState, useCallback, useMemo, useRef, useLayoutEffect } from 'react';
import { Campaign, AdRow, AdType, CopyItem, AdRowSlots, SlotItem, Asset, GlobalPromptSettings, CampaignBrief, normalizeHeadlineSlots, mergeAdTypes } from '@/types';
import { DndProvider } from '@/lib/dnd';
import { CopywriterPanel, type CopywriterHandle } from './Copywriter';
import { Palette, type PaletteTab } from './Palette';
import type { CopyTarget, UseCopyResult } from './CopyTarget';
import { AssemblyLine, type AssemblyView } from './AssemblyLine';
import { AssetLibrary } from './AssetLibrary';
import { AdNamer } from './AdNamer';
import { FolderOpen, Settings2, Tag } from 'lucide-react';
import { useMetaConnection } from '@/hooks';
import { useAuth } from '@/components/AuthContext';
import { loadFolderAssets } from '@/lib/google';
import { findSlotFor, rowLabel } from '@/lib/ai/rowContext';
import { countPhrase, pickTopCopy } from '@/lib/ai/prompts';
import { aggregateTopCopy } from '@/lib/meta/topCopy';
import { copyUsage } from '@/lib/activePalette';

// Default brief for legacy campaigns that don't have the brief property
const DEFAULT_BRIEF: CampaignBrief = {
    keyMessages: '',
    driveFolderUrl: null,
};


interface BuildModeProps {
    campaign: Campaign;
    onUpdateCampaign: (updates: Partial<Campaign>, actionDescription?: string) => void;
    globalSettings: GlobalPromptSettings;
    /** Other campaigns, for "Copy context from campaign" */
    otherCampaigns: { id: string; name: string; brief?: CampaignBrief }[];
    /** Open Settings modal directly on the Copywriter tab. */
    onOpenCopywriterSettings?: () => void;
}

type TabId = 'assets' | 'assembly' | 'namer';

// Split-screen palette is a per-browser preference
const WIDE_PALETTE_KEY = 'mco.paletteWide';
function readWidePalette(): boolean {
    try { return typeof window !== 'undefined' && window.localStorage.getItem(WIDE_PALETTE_KEY) === '1'; } catch { return false; }
}

// Focus or All ads is a per-browser preference too; Focus by default
const ASSEMBLY_VIEW_KEY = 'mco.assemblyView';
function readAssemblyView(): AssemblyView {
    try { return typeof window !== 'undefined' && window.localStorage.getItem(ASSEMBLY_VIEW_KEY) === 'all' ? 'all' : 'focus'; } catch { return 'focus'; }
}

// How much of the width the ad takes in Focus (the copy panel gets the rest)
const FOCUS_SPLIT_KEY = 'mco.focusWidth';
const FOCUS_SPLIT_DEFAULT = 45;
function readFocusSplit(): number {
    try {
        const n = Number(typeof window !== 'undefined' ? window.localStorage.getItem(FOCUS_SPLIT_KEY) : NaN);
        return n >= 30 && n <= 70 ? n : FOCUS_SPLIT_DEFAULT;
    } catch { return FOCUS_SPLIT_DEFAULT; }
}

// Tab configuration
const TABS: { id: TabId; label: string; icon: React.ReactNode }[] = [
    { id: 'assets', label: 'Assets', icon: <FolderOpen size={16} /> },
    { id: 'assembly', label: 'Assembly', icon: <Settings2 size={16} /> },
    { id: 'namer', label: 'Offline Ad Namer', icon: <Tag size={16} /> },
];

function BuildModeContent({
    campaign,
    onUpdateCampaign,
    globalSettings,
    otherCampaigns,
    onOpenCopywriterSettings,
}: BuildModeProps) {
    const [activeTab, setActiveTab] = useState<TabId>('assembly');
    const [assemblyView, setAssemblyViewState] = useState<AssemblyView>(readAssemblyView);
    // All ads starts with the copy panel folded (Focus docks it beside the ad instead)
    const [isPaletteCollapsed, setIsPaletteCollapsed] = useState(() => readAssemblyView() === 'all');
    const setAssemblyView = useCallback((view: AssemblyView) => {
        setAssemblyViewState(view);
        if (view === 'all') setIsPaletteCollapsed(true);
        try { window.localStorage.setItem(ASSEMBLY_VIEW_KEY, view); } catch { /* private mode */ }
    }, []);
    const [paletteTab, setPaletteTab] = useState<PaletteTab>('write');
    // The selected ad: Use fills it and the copywriter writes for it. It follows the row you work in.
    const [copyTargetId, setCopyTargetId] = useState<string | null>(campaign.rows[0]?.id ?? null);
    const [isPaletteWide, setIsPaletteWide] = useState(readWidePalette);
    const toggleWidePalette = useCallback(() => {
        setIsPaletteWide(wide => {
            try { window.localStorage.setItem(WIDE_PALETTE_KEY, wide ? '0' : '1'); } catch { /* private mode */ }
            return !wide;
        });
    }, []);
    const [driveAssets, setDriveAssets] = useState<Asset[]>([]);
    const [isImportingFromMeta, setIsImportingFromMeta] = useState(false);
    const [isAssetsLoading, setIsAssetsLoading] = useState(false);

    // Meta connection hook
    const { isConnected: metaConnected, fetchTopPerformers } = useMetaConnection();
    const { user, driveAccessToken } = useAuth();

    // Safe brief reference - handle legacy campaigns without brief
    const safeBrief: CampaignBrief = campaign.brief ?? DEFAULT_BRIEF;

    // Which ads use each Active Palette item
    const usage = useMemo(() =>
        copyUsage(campaign.rows, campaign.palette.active),
        [campaign.rows, campaign.palette.active]
    );

    // ========================================
    // Campaign Brief Handlers
    // ========================================

    // Latest campaign for async callbacks (page reads finish after more edits).
    // A layout effect, so it's current before the rows' own effects run (an ad
    // name saving itself reads it in the same commit as the change behind it).
    const campaignRef = useRef(campaign);
    useLayoutEffect(() => { campaignRef.current = campaign; }, [campaign]);

    const handleBriefChange = useCallback((updates: Partial<CampaignBrief>) => {
        onUpdateCampaign({
            brief: { ...(campaignRef.current.brief ?? DEFAULT_BRIEF), ...updates },
        });
    }, [onUpdateCampaign]);

    const updateBrief = useCallback((update: (brief: CampaignBrief) => CampaignBrief) => {
        const next = update(campaignRef.current.brief ?? DEFAULT_BRIEF);
        campaignRef.current = { ...campaignRef.current, brief: next };
        onUpdateCampaign({ brief: next });
    }, [onUpdateCampaign]);

    // Drive folder URL handler
    const handleDriveFolderUrlChange = useCallback((url: string | null) => {
        handleBriefChange({ driveFolderUrl: url });
    }, [handleBriefChange]);

    // Handle assets loaded from Drive
    const handleDriveAssetsLoaded = useCallback((assets: Asset[]) => {
        setDriveAssets(assets);
    }, []);

    const extractFolderId = (folderUrl: string): string | null => {
        const match = folderUrl.match(/folders\/([a-zA-Z0-9_-]{1,200})/);
        const candidate = match?.[1] || folderUrl.trim();
        return /^[a-zA-Z0-9_-]{1,200}$/.test(candidate) ? candidate : null;
    };

    const handleAssetThumbnailCached = useCallback((driveFileId: string, permanentThumbnailUrl: string) => {
        setDriveAssets(prev => prev.map(a =>
            a.driveFileId === driveFileId && !a.permanentThumbnailUrl
                ? { ...a, permanentThumbnailUrl }
                : a
        ));
    }, []);

    // Refresh assets from stored folder URL (called after Drive reconnect)
    const handleRefreshAssets = useCallback(async () => {
        const folderUrl = safeBrief.driveFolderUrl;
        if (!folderUrl || !driveAccessToken) return;
        const folderId = extractFolderId(folderUrl);
        if (!folderId) return;

        setIsAssetsLoading(true);
        try {
            const loadedAssets = await loadFolderAssets(
                driveAccessToken,
                folderId,
                undefined,
                undefined,
                handleAssetThumbnailCached,
            );
            setDriveAssets(loadedAssets);
        } catch (err) {
            console.error('Failed to refresh assets:', err);
        } finally {
            setIsAssetsLoading(false);
        }
    }, [safeBrief.driveFolderUrl, driveAccessToken, handleAssetThumbnailCached]);

    // Auto-refresh assets once per (token, folder) when Drive is connected and assets are empty.
    // BuildMode is the single owner of auto-loading so AssetLibrary doesn't trigger a duplicate fetch.
    const autoLoadedFolderRef = useRef<string | null>(null);
    React.useEffect(() => {
        const folderUrl = safeBrief.driveFolderUrl;
        if (!folderUrl || !driveAccessToken || driveAssets.length > 0) return;
        const folderId = extractFolderId(folderUrl);
        if (!folderId) return;
        const loadKey = `${driveAccessToken}|${folderId}`;
        if (autoLoadedFolderRef.current === loadKey) return;
        autoLoadedFolderRef.current = loadKey;

        const controller = new AbortController();
        (async () => {
            setIsAssetsLoading(true);
            try {
                const loadedAssets = await loadFolderAssets(
                    driveAccessToken,
                    folderId,
                    undefined,
                    controller.signal,
                    handleAssetThumbnailCached,
                );
                if (!controller.signal.aborted) setDriveAssets(loadedAssets);
            } catch (err) {
                if (!controller.signal.aborted) console.error('Failed to refresh assets:', err);
            } finally {
                if (!controller.signal.aborted) setIsAssetsLoading(false);
            }
        })();
        return () => { controller.abort(); };
    }, [safeBrief.driveFolderUrl, driveAccessToken, driveAssets.length, handleAssetThumbnailCached]);

    // ========================================
    // Palette Handlers
    // ========================================

    const handleAddToActive = useCallback((item: CopyItem): CopyItem => {
        const current = campaignRef.current;
        const norm = (t: string) => t.trim().toLowerCase();
        const existing = current.palette.active.find(
            a => a.type === item.type && norm(a.text) === norm(item.text)
        );
        if (existing) return existing;

        const nextPalette = {
            ...current.palette,
            active: [...current.palette.active, item],
        };
        campaignRef.current = { ...current, palette: nextPalette };
        onUpdateCampaign({ palette: nextPalette }, 'Add 1 to Active Palette');
        return item;
    }, [onUpdateCampaign]);

    const handleRemoveFromActive = useCallback((id: string) => {
        onUpdateCampaign({
            palette: {
                ...campaign.palette,
                active: campaign.palette.active.filter(item => item.id !== id),
            },
        }, 'Remove from Active Palette');
    }, [campaign.palette, onUpdateCampaign]);

    const handleRemoveManyFromActive = useCallback((ids: string[]) => {
        const drop = new Set(ids);
        onUpdateCampaign({
            palette: {
                ...campaign.palette,
                active: campaign.palette.active.filter(item => !drop.has(item.id)),
            },
        }, `Remove ${ids.length} from Active Palette`);
    }, [campaign.palette, onUpdateCampaign]);

    // Import top performers from Meta: the copy behind most of the spend (see topCopy.ts)
    const [importNote, setImportNote] = useState<{ ok: boolean; message: string } | null>(null);
    const mountedRef = useRef(true);
    React.useEffect(() => {
        mountedRef.current = true;
        return () => { mountedRef.current = false; };
    }, []);
    const handleImportFromMeta = useCallback(async (productFilter?: string) => {
        setIsImportingFromMeta(true);
        setImportNote(null);
        try {
            const filter = productFilter?.trim();
            // Meta matches the filter, so every ad is searched; aggregateTopCopy checks it again.
            const ads = await fetchTopPerformers({ datePreset: 'last_90d', limit: 200, productFilter: filter || undefined });
            if (!mountedRef.current) return;
            const { items, matchedAds } = aggregateTopCopy(ads, filter);
            if (matchedAds === 0 || items.length === 0) {
                setImportNote({ ok: false, message: filter ? `No ads with spend in the last 90 days match "${filter}".` : 'No ads with spend in the last 90 days.' });
                return;
            }
            const now = Date.now();
            const current = campaignRef.current;
            const keyOf = (i: { type: string; text: string }) => `${i.type}:${i.text.trim().replace(/\s+/g, ' ').toLowerCase()}`;
            const existing = new Set(current.palette.historical.map(keyOf));
            const fresh: CopyItem[] = items
                .filter(i => !existing.has(keyOf(i)))
                .map((i, index) => ({
                    id: `meta-${i.type === 'headline' ? 'h' : 'pt'}-${index}-${now}`,
                    text: i.text,
                    type: i.type,
                    source: 'historical' as const,
                    metrics: { spend: i.spend, ctr: i.ctr, roas: i.roas },
                    sourceAdNames: i.adNames,
                    createdAt: new Date(),
                }));
            const count = (type: CopyItem['type']) => {
                const n = fresh.filter(i => i.type === type).length;
                return `${n} ${type === 'headline' ? (n === 1 ? 'headline' : 'headlines') : (n === 1 ? 'primary text' : 'primary texts')}`;
            };
            const from = filter ? ` from "${filter}" ads` : '';
            if (fresh.length === 0) {
                setImportNote({ ok: true, message: `Already up to date${from}.` });
                return;
            }
            const merged = [...fresh, ...current.palette.historical]
                .sort((a, b) => (b.metrics?.spend ?? 0) - (a.metrics?.spend ?? 0))
                .slice(0, 100);
            onUpdateCampaign({
                palette: { ...current.palette, historical: merged },
            }, `Import ${fresh.length} top performers from Meta`);
            setImportNote({ ok: true, message: `Added ${count('headline')} and ${count('primary_text')}${from}.` });
        } catch (error) {
            if (!mountedRef.current) return;
            console.error('Failed to import from Meta:', error);
            setImportNote({ ok: false, message: `Couldn't import from Meta: ${error instanceof Error ? error.message : 'unknown error'}` });
        } finally {
            if (mountedRef.current) setIsImportingFromMeta(false);
        }
    }, [fetchTopPerformers, onUpdateCampaign]);

    // Clear the historical palette (does not affect active palette)
    const handleClearHistorical = useCallback(() => {
        if (campaign.palette.historical.length === 0) return;

        onUpdateCampaign({
            palette: {
                ...campaign.palette,
                historical: [],
            },
        }, 'Cleared Top Performers palette');
    }, [campaign.palette, onUpdateCampaign]);

    // Edit Active Palette item AND propagate changes to non-customized slots
    const handleEditActiveItem = useCallback((id: string, newText: string) => {
        // Find the item being edited
        const editedItem = campaign.palette.active.find(item => item.id === id);
        if (!editedItem) return;

        // Update the palette item
        const updatedPalette = {
            ...campaign.palette,
            active: campaign.palette.active.map(item =>
                item.id === id ? { ...item, text: newText } : item
            ),
        };

        // Propagate to all non-customized slots in rows that reference this item
        const updatedRows = campaign.rows.map(row => {
            let hasChanges = false;
            const updatedSlots = { ...row.slots };

            // Update primary texts
            const newPrimaryTexts = updatedSlots.primaryTexts.map(slot => {
                if (slot && slot.masterItem.id === id && !slot.isCustomized) {
                    hasChanges = true;
                    return {
                        ...slot,
                        masterItem: { ...slot.masterItem, text: newText },
                    };
                }
                return slot;
            });

            // Update headlines
            const newHeadlines = updatedSlots.headlines.map(slot => {
                if (slot && slot.masterItem.id === id && !slot.isCustomized) {
                    hasChanges = true;
                    return {
                        ...slot,
                        masterItem: { ...slot.masterItem, text: newText },
                    };
                }
                return slot;
            });

            if (hasChanges) {
                return {
                    ...row,
                    slots: {
                        ...updatedSlots,
                        primaryTexts: newPrimaryTexts,
                        headlines: newHeadlines,
                    },
                    updatedAt: new Date(),
                };
            }
            return row;
        });

        onUpdateCampaign({
            palette: updatedPalette,
            rows: updatedRows,
        }, 'Edit Palette item (global update)');
    }, [campaign.palette, campaign.rows, onUpdateCampaign]);

    // ========================================
    // Assembly Line Handlers
    // ========================================

    // Builds on the latest rows (campaignRef), so updates from several rows in
    // one tick, such as ad names saving themselves, don't overwrite each other.
    const handleUpdateRow = useCallback((rowId: string, updates: Partial<AdRow>) => {
        const current = campaignRef.current;
        const rows = current.rows.map(row =>
            row.id === rowId ? { ...row, ...updates, updatedAt: new Date() } : row
        );
        campaignRef.current = { ...current, rows };
        onUpdateCampaign({ rows }, 'Update row');
    }, [onUpdateCampaign]);

    // The copywriter's type picker: same as picking a type on the row (assets are kept)
    const handleSetAdType = useCallback((rowId: string, adType: AdType) => {
        const row = campaignRef.current.rows.find(r => r.id === rowId);
        if (!row) return;
        handleUpdateRow(rowId, {
            adType,
            slots: { ...row.slots, headlines: normalizeHeadlineSlots(row.slots.headlines, adType, row.assets.length) },
        });
    }, [handleUpdateRow]);
    const adTypes = useMemo(() => mergeAdTypes(globalSettings.adTypes), [globalSettings.adTypes]);

    const handleDeleteRow = useCallback((rowId: string) => {
        onUpdateCampaign({
            rows: campaign.rows.filter(row => row.id !== rowId),
        }, 'Delete row');
    }, [campaign.rows, onUpdateCampaign]);

    const handleDuplicateRow = useCallback((rowId: string) => {
        const rowToDuplicate = campaign.rows.find(row => row.id === rowId);
        if (rowToDuplicate) {
            const {
                lastPublishedAt: _lastPublishedAt,
                metaAdId: _metaAdId,
                reviewStatus: _reviewStatus,
                approvedAt: _approvedAt,
                comments: _comments,
                ...cleanRow
            } = rowToDuplicate;
            void _lastPublishedAt; void _metaAdId; void _reviewStatus; void _approvedAt; void _comments;
            const newRow: AdRow = {
                ...cleanRow,
                id: `row-${Date.now()}`,
                assets: [...rowToDuplicate.assets],
                slots: {
                    ...rowToDuplicate.slots,
                    primaryTexts: [...rowToDuplicate.slots.primaryTexts],
                    headlines: [...rowToDuplicate.slots.headlines],
                },
                createdAt: new Date(),
                updatedAt: new Date(),
            };
            const index = campaign.rows.findIndex(row => row.id === rowId);
            const newRows = [...campaign.rows];
            newRows.splice(index + 1, 0, newRow);
            onUpdateCampaign({ rows: newRows }, 'Duplicate row');
            setCopyTargetId(newRow.id);
        }
    }, [campaign.rows, onUpdateCampaign]);

    const handleDuplicateStructure = useCallback((rowId: string) => {
        const rowToDuplicate = campaign.rows.find(row => row.id === rowId);
        if (rowToDuplicate) {
            const {
                lastPublishedAt: _lastPublishedAt,
                metaAdId: _metaAdId,
                reviewStatus: _reviewStatus,
                approvedAt: _approvedAt,
                comments: _comments,
                ...cleanRow
            } = rowToDuplicate;
            void _lastPublishedAt; void _metaAdId; void _reviewStatus; void _approvedAt; void _comments;
            const newRow: AdRow = {
                ...cleanRow,
                id: `row-${Date.now()}`,
                assets: [], // Strip assets
                slots: {
                    ...rowToDuplicate.slots,
                    primaryTexts: [...rowToDuplicate.slots.primaryTexts],
                    // Assets are stripped, so shrink carousel-grown headline
                    // slots back (filled ones are kept)
                    headlines: normalizeHeadlineSlots(rowToDuplicate.slots.headlines, rowToDuplicate.adType, 0),
                },
                createdAt: new Date(),
                updatedAt: new Date(),
            };
            const index = campaign.rows.findIndex(row => row.id === rowId);
            const newRows = [...campaign.rows];
            newRows.splice(index + 1, 0, newRow);
            onUpdateCampaign({ rows: newRows }, 'Duplicate structure');
            setCopyTargetId(newRow.id);
        }
    }, [campaign.rows, onUpdateCampaign]);

    const handleAddRow = useCallback(() => {
        const emptySlots: AdRowSlots = {
            primaryTexts: [null, null, null, null, null],
            headlines: [null, null, null, null, null],
            destinationUrl: null,
        };
        const newRow: AdRow = {
            id: `row-${Date.now()}`,
            assets: [],
            slots: emptySlots,
            // adType intentionally omitted - user must select
            createdAt: new Date(),
            updatedAt: new Date(),
        };
        onUpdateCampaign({ rows: [...campaign.rows, newRow] }, 'Add row');
        setCopyTargetId(newRow.id);
    }, [campaign.rows, onUpdateCampaign]);

    // Apply to All Rows - applies a single slot item to the same position in all rows
    const handleApplyToAllRows = useCallback((
        slotType: 'headline' | 'primary_text',
        slotIndex: number,
        item: SlotItem
    ) => {
        const updatedRows = campaign.rows.map(row => {
            const updatedSlots = { ...row.slots };

            if (slotType === 'headline') {
                // Rows can have different headline counts (carousels grow theirs) —
                // skip rows without this slot rather than creating sparse arrays
                if (slotIndex >= updatedSlots.headlines.length) return row;
                const newHeadlines = [...updatedSlots.headlines];
                newHeadlines[slotIndex] = { ...item }; // Clone to avoid reference issues
                updatedSlots.headlines = newHeadlines;
            } else {
                if (slotIndex >= updatedSlots.primaryTexts.length) return row;
                const newPrimaryTexts = [...updatedSlots.primaryTexts];
                newPrimaryTexts[slotIndex] = { ...item };
                updatedSlots.primaryTexts = newPrimaryTexts;
            }

            return { ...row, slots: updatedSlots, updatedAt: new Date() };
        });

        const previewText = (item.localText || item.masterItem.text).slice(0, 25);
        onUpdateCampaign(
            { rows: updatedRows },
            `Apply "${previewText}..." to ${slotType === 'headline' ? 'Headline' : 'Primary Text'} ${slotIndex + 1} across all rows`
        );
    }, [campaign.rows, onUpdateCampaign]);

    // ========================================
    // Copywriter
    // ========================================

    const copywriterRef = useRef<CopywriterHandle>(null);
    // Focus: the copy panel is docked to the right of the ad, always open
    const docked = activeTab === 'assembly' && assemblyView === 'focus' && campaign.rows.length > 0;
    const workRef = useRef<HTMLDivElement>(null);
    const [focusSplit, setFocusSplit] = useState(readFocusSplit);
    // Drag the bar between the ad (left) and the copy panel (right); double-click resets it
    const startSplitDrag = useCallback((e: React.PointerEvent) => {
        const box = workRef.current?.getBoundingClientRect();
        if (!box) return;
        e.preventDefault();
        let last = focusSplit;
        const move = (ev: PointerEvent) => {
            last = Math.round(Math.min(70, Math.max(30, ((ev.clientX - box.left) / box.width) * 100)));
            setFocusSplit(last);
        };
        const up = () => {
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerup', up);
            window.removeEventListener('pointercancel', up);
            try { window.localStorage.setItem(FOCUS_SPLIT_KEY, String(last)); } catch { /* private mode */ }
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
        window.addEventListener('pointercancel', up);
    }, [focusSplit]);
    const resetSplit = useCallback(() => {
        setFocusSplit(FOCUS_SPLIT_DEFAULT);
        try { window.localStorage.removeItem(FOCUS_SPLIT_KEY); } catch { /* private mode */ }
    }, []);
    const paletteCollapsed = !docked && isPaletteCollapsed;
    // Keep the target on a real row (rows get added, deleted, reordered)
    const effectiveTargetId = campaign.rows.some(r => r.id === copyTargetId) ? copyTargetId : campaign.rows[0]?.id ?? null;

    // The copywriter lives in the Palette: a row's sparkle opens it on the Copywriter tab.
    const showCopywriter = useCallback(() => {
        setIsPaletteCollapsed(false);
        setPaletteTab('write');
    }, []);

    // A row's sparkle (All ads) opens that ad in Focus with the copywriter
    const handleAimCopywriter = useCallback((rowId: string) => {
        setCopyTargetId(rowId);
        setAssemblyView('focus');
        showCopywriter();
        copywriterRef.current?.open();
    }, [showCopywriter, setAssemblyView]);

    // Top Performers are shared context for every row (part of the cached prefix)
    const topCopy = useMemo(() => pickTopCopy(campaign.palette.historical.map(i => ({
        type: i.type, text: i.text, spend: i.metrics?.spend, ctr: i.metrics?.ctr,
    }))), [campaign.palette.historical]);

    const handleRiff = useCallback((item: CopyItem) => {
        showCopywriter();
        copywriterRef.current?.riff(item);
    }, [showCopywriter]);

    const handleTargetRow = useCallback((rowId: string) => {
        setCopyTargetId(rowId);
        document.getElementById(`ad-row-${rowId}`)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }, []);

    // Drop chosen copy into the row's next empty slot, and into the Active Palette.
    const handleUseCopy = useCallback((rowId: string, item: CopyItem): UseCopyResult => {
        const current = campaignRef.current;
        const index = current.rows.findIndex(r => r.id === rowId);
        if (index === -1) return { ok: false, message: 'That row no longer exists' };
        const row = current.rows[index];
        const place = findSlotFor(row, item.type, item.text);
        const column = item.type === 'headline' ? 'Headline' : 'Primary text';
        if (!place.ok) {
            return {
                ok: false,
                message: place.reason === 'duplicate'
                    ? `Already in ${rowLabel(row, index)}`
                    : `${column} slots in ${rowLabel(row, index)} are full. Drag it onto one to replace it.`,
            };
        }
        const norm = (t: string) => t.trim().toLowerCase();
        const existing = current.palette.active.find(a => a.type === item.type && norm(a.text) === norm(item.text));
        // New to Active: keep where it came from (top performer, AI); a top performer gets its own id, as when dragged in.
        const master: CopyItem = existing ?? {
            ...item,
            id: item.source === 'historical' ? `${item.id}-copy-${Date.now()}` : item.id,
            source: item.source ?? 'ai_generated',
            createdAt: new Date(),
        };
        const key = item.type === 'headline' ? 'headlines' : 'primaryTexts';
        const nextSlots = [...row.slots[key]];
        const { sourceAdNames: _droppedAdNames, ...leanMaster } = master;
        void _droppedAdNames;
        nextSlots[place.slotIndex] = { masterItem: leanMaster, isCustomized: false };
        const updates: Partial<Campaign> = {
            rows: current.rows.map(r => (r.id === rowId
                ? { ...r, slots: { ...r.slots, [key]: nextSlots }, updatedAt: new Date() }
                : r)),
            palette: existing ? current.palette : { ...current.palette, active: [...current.palette.active, master] },
        };
        campaignRef.current = { ...current, ...updates } as Campaign;
        onUpdateCampaign(updates, 'Use copy');
        return { ok: true, message: `Added to ${rowLabel(row, index)} · ${column} ${place.slotIndex + 1}` };
    }, [onUpdateCampaign]);

    // Add a copy item into the next empty slot on every ad in the campaign in one batched update.
    const handleUseCopyAll = useCallback((item: CopyItem): UseCopyResult => {
        const current = campaignRef.current;
        if (current.rows.length === 0) return { ok: false, message: 'Add an ad first' };
        const norm = (t: string) => t.trim().toLowerCase();
        const existing = current.palette.active.find(a => a.type === item.type && norm(a.text) === norm(item.text));
        const master: CopyItem = existing ?? {
            ...item,
            id: item.source === 'historical' ? `${item.id}-copy-${Date.now()}` : item.id,
            source: item.source ?? 'ai_generated',
            createdAt: new Date(),
        };
        const { sourceAdNames: _droppedAdNames, ...leanMaster } = master;
        void _droppedAdNames;
        const key = item.type === 'headline' ? 'headlines' : 'primaryTexts';
        const now = new Date();
        let added = 0;
        let skipped = 0;
        const nextRows = current.rows.map(row => {
            const place = findSlotFor(row, item.type, item.text);
            if (!place.ok) {
                skipped++;
                return row;
            }
            added++;
            const nextSlots = [...row.slots[key]];
            nextSlots[place.slotIndex] = { masterItem: leanMaster, isCustomized: false };
            return { ...row, slots: { ...row.slots, [key]: nextSlots }, updatedAt: now };
        });
        if (added === 0) {
            return { ok: false, message: 'Already in every ad or all slots are full.' };
        }
        const updates: Partial<Campaign> = {
            rows: nextRows,
            palette: existing ? current.palette : { ...current.palette, active: [...current.palette.active, master] },
        };
        campaignRef.current = { ...current, ...updates } as Campaign;
        onUpdateCampaign(updates, 'Use copy on all ads');
        return {
            ok: true,
            message: skipped > 0
                ? `Added to ${added} ad${added === 1 ? '' : 's'} (${skipped} already had it or full)`
                : `Added to all ${added} ad${added === 1 ? '' : 's'}`,
        };
    }, [onUpdateCampaign]);

    // Fill this ad: each piece goes into the row's next empty slot of its type, in
    // order, until it has what was asked for (copy already in the ad is skipped).
    const handleFill = useCallback((rowId: string, items: CopyItem[], counts: { headlines: number; primaryTexts: number }): UseCopyResult => {
        const current = campaignRef.current;
        const index = current.rows.findIndex(r => r.id === rowId);
        if (index === -1) return { ok: false, message: 'Ad not found.' };
        const label = rowLabel(current.rows[index], index);
        const norm = (t: string) => t.trim().toLowerCase();
        const activeCopy = [...current.palette.active];
        let workingRow: AdRow = {
            ...current.rows[index],
            slots: {
                ...current.rows[index].slots,
                headlines: [...current.rows[index].slots.headlines],
                primaryTexts: [...current.rows[index].slots.primaryTexts],
            },
        };
        const placed = { headlines: 0, primaryTexts: 0 };
        const now = new Date();
        let paletteChanged = false;
        for (const item of items) {
            const key = item.type === 'headline' ? 'headlines' : 'primaryTexts';
            if (placed[key] >= counts[key]) continue;
            const place = findSlotFor(workingRow, item.type, item.text);
            if (!place.ok) continue;
            let master = activeCopy.find(a => a.type === item.type && norm(a.text) === norm(item.text));
            if (!master) {
                master = {
                    ...item,
                    id: item.source === 'historical' ? `${item.id}-copy-${Date.now()}` : item.id,
                    source: item.source ?? 'ai_generated',
                    createdAt: now,
                };
                activeCopy.push(master);
                paletteChanged = true;
            }
            const { sourceAdNames: _droppedAdNames, ...leanMaster } = master;
            void _droppedAdNames;
            const nextSlots = [...workingRow.slots[key]];
            nextSlots[place.slotIndex] = { masterItem: leanMaster, isCustomized: false };
            workingRow = { ...workingRow, slots: { ...workingRow.slots, [key]: nextSlots }, updatedAt: now };
            placed[key]++;
        }
        if (placed.headlines + placed.primaryTexts === 0) {
            return { ok: false, message: `Nothing went into ${label}: its slots are full or already hold this copy.` };
        }
        const updates: Partial<Campaign> = {
            rows: current.rows.map(r => (r.id === rowId ? workingRow : r)),
            ...(paletteChanged ? { palette: { ...current.palette, active: activeCopy } } : {}),
        };
        campaignRef.current = { ...current, ...updates } as Campaign;
        onUpdateCampaign(updates, 'Fill ad copy');
        return { ok: true, message: `Filled ${countPhrase(placed)} in ${label}.` };
    }, [onUpdateCampaign]);

    // The selected ad as every copy card sees it: Use, "In ad" and "Full" all come from here.
    const copyTarget = useMemo<CopyTarget>(() => {
        const index = campaign.rows.findIndex(r => r.id === effectiveTargetId);
        const row = index >= 0 ? campaign.rows[index] : null;
        return {
            label: row ? rowLabel(row, index) : null,
            placeFor: item => {
                if (!row) return null;
                const place = findSlotFor(row, item.type, item.text);
                return place.ok ? 'free' : place.reason === 'duplicate' ? 'in' : 'full';
            },
            use: item => (row ? handleUseCopy(row.id, item) : { ok: false, message: 'Add an ad first' }),
        };
    }, [campaign.rows, effectiveTargetId, handleUseCopy]);

    // ========================================
    // Render
    // ========================================

    return (
        <div className="flex flex-col h-full">
            {/* Tab Bar */}
            <div className="flex border-b border-[var(--border-primary)] bg-[var(--bg-secondary)]">
                {TABS.map(tab => (
                    <button
                        key={tab.id}
                        onClick={() => setActiveTab(tab.id)}
                        className={`
                            flex items-center gap-2 px-5 py-3 text-sm font-medium
                            border-b-2 transition-all duration-200
                            ${activeTab === tab.id
                                ? 'border-[var(--accent-primary)] text-[var(--accent-primary)] bg-[var(--bg-primary)]'
                                : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-tertiary)]'
                            }
                        `}
                    >
                        {tab.icon}
                        {tab.label}
                    </button>
                ))}
            </div>

            {/* Main Content Area */}
            <div ref={workRef} className="flex flex-1 overflow-hidden">
                {/* Tab Content (Focus: the ad in a column on the left, the copy panel on the right) */}
                <div
                    className={docked ? 'flex flex-col h-full min-w-0 shrink-0' : 'flex-1 overflow-hidden'}
                    style={docked ? { width: `${focusSplit}%` } : undefined}
                >
                    <div className="h-full" style={{ display: activeTab === 'assets' ? 'block' : 'none' }}>
                        <AssetLibrary
                            driveFolderUrl={safeBrief.driveFolderUrl}
                            onDriveFolderUrlChange={handleDriveFolderUrlChange}
                            assets={driveAssets}
                            onAssetsLoaded={handleDriveAssetsLoaded}
                            isLoading={isAssetsLoading}
                            onAssetThumbnailCached={handleAssetThumbnailCached}
                        />
                    </div>

                    <div className={docked ? 'flex flex-col flex-1 min-h-0' : 'h-full'} style={{ display: activeTab === 'assembly' ? (docked ? 'flex' : 'block') : 'none' }}>
                        <AssemblyLine
                            rows={campaign.rows}
                            onUpdateRow={handleUpdateRow}
                            onDeleteRow={handleDeleteRow}
                            onDuplicateRow={handleDuplicateRow}
                            onDuplicateStructure={handleDuplicateStructure}
                            onAddRow={handleAddRow}
                            onApplyToAllRows={handleApplyToAllRows}
                            cachedDriveAssets={driveAssets}
                            onAddToActive={handleAddToActive}
                            userName={user?.displayName || undefined}
                            globalSettings={globalSettings}
                            onRefreshAssets={handleRefreshAssets}
                            hasFolderConfigured={!!safeBrief.driveFolderUrl}
                            isAssetsLoading={isAssetsLoading}
                            copyTargetRowId={effectiveTargetId}
                            onAimCopywriter={handleAimCopywriter}
                            onSelectRow={setCopyTargetId}
                            view={assemblyView}
                            onViewChange={setAssemblyView}
                        />
                    </div>

                    <div className="h-full" style={{ display: activeTab === 'namer' ? 'block' : 'none' }}>
                        <AdNamer globalSettings={globalSettings} />
                    </div>
                </div>

                {docked && (
                    <div
                        role="separator"
                        aria-orientation="vertical"
                        aria-label="Resize the ad and the copy panel"
                        title="Drag to resize · double-click to reset"
                        onPointerDown={startSplitDrag}
                        onDoubleClick={resetSplit}
                        className="shrink-0 w-2 -mx-1 relative z-10 cursor-col-resize group flex items-center justify-center"
                    >
                        <span className="w-1 h-10 rounded-full bg-border group-hover:bg-amber-400/70 transition-colors" />
                    </div>
                )}

                {/* Palette (Always Visible): copy library and the copywriter */}
                <Palette
                    historicalItems={campaign.palette.historical}
                    activeItems={campaign.palette.active}
                    onRemoveFromActive={handleRemoveFromActive}
                    onRemoveManyFromActive={handleRemoveManyFromActive}
                    onEditActiveItem={handleEditActiveItem}
                    isCollapsed={paletteCollapsed}
                    onToggleCollapse={() => setIsPaletteCollapsed(!isPaletteCollapsed)}
                    docked={docked}
                    usage={usage}
                    onImportFromMeta={handleImportFromMeta}
                    isImportingFromMeta={isImportingFromMeta}
                    importNote={importNote}
                    onDismissImportNote={() => setImportNote(null)}
                    metaConnected={metaConnected}
                    onClearHistorical={handleClearHistorical}
                    onRiff={handleRiff}
                    rows={campaign.rows}
                    targetRowId={effectiveTargetId}
                    onTargetRow={handleTargetRow}
                    target={copyTarget}
                    onUseAll={handleUseCopyAll}
                    tab={paletteTab}
                    onTabChange={setPaletteTab}
                    isWide={isPaletteWide}
                    onToggleWide={toggleWidePalette}
                    copywriter={
                        <CopywriterPanel
                            ref={copywriterRef}
                            campaignId={campaign.id}
                            rows={campaign.rows}
                            getLatestRows={() => campaignRef.current.rows}
                            targetRowId={effectiveTargetId}
                            brief={safeBrief}
                            onBriefChange={updateBrief}
                            otherCampaigns={otherCampaigns}
                            globalSettings={globalSettings}
                            target={copyTarget}
                            onTargetRow={handleTargetRow}
                            onOpenSettings={onOpenCopywriterSettings}
                            topCopy={topCopy}
                            onFill={handleFill}
                            adTypes={adTypes}
                            onSetAdType={handleSetAdType}
                        />
                    }
                />
            </div>
        </div>
    );
}

export function BuildMode(props: BuildModeProps) {
    return (
        <DndProvider>
            <BuildModeContent {...props} />
        </DndProvider>
    );
}
