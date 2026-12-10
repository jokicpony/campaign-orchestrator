'use client';

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { CheckCircle2, MessageSquare, AlertCircle, ChevronLeft, ChevronRight, Image as ImageIcon, Send, Grid3X3, ChevronDown, Upload, Square, CheckSquare, RotateCcw } from 'lucide-react';
import { Campaign, AdRow, GlobalPromptSettings, mergeAdTypes, AD_TYPE_COLORS } from '@/types';
import { useAuth } from '@/components/AuthContext';
import { PublishWizard, AdPublishResult } from '@/components/PublishWizard';
import { ReviewActions } from './ReviewActions';
import { ReviewCard, MiniCard } from './ReviewCard';

interface ReviewModeProps {
    campaign: Campaign;
    onUpdateRow: (rowId: string, updates: Partial<AdRow>) => void;
    /** Several rows in one update; `saveNow` skips the save debounce. */
    onUpdateRows: (updates: Record<string, Partial<AdRow>>, opts?: { saveNow?: boolean }) => void;
    globalSettings: GlobalPromptSettings;
    /** Disable Review keyboard shortcuts while an outer modal (e.g. Settings) is open. */
    shortcutsDisabled?: boolean;
    /** A teammate holds the campaign lock: published marks couldn't be saved, so publishing is off. */
    publishLocked?: boolean;
}

// Priority sort: builder responded (needs reviewer attention) > pending > reviewed
function getRowPriority(row: AdRow): number {
    const comments = row.comments || [];
    const lastComment = comments.length > 0 ? comments[comments.length - 1] : null;
    const lastCommentFromBuilder = lastComment?.author === 'builder';

    if (lastCommentFromBuilder && row.reviewStatus !== 'reviewed') return 0; // Highest priority
    if (row.reviewStatus === 'reviewed') return 2; // Lowest priority
    return 1; // Pending/needs changes in middle
}

export function ReviewMode({ campaign, onUpdateRow, onUpdateRows, globalSettings, shortcutsDisabled = false, publishLocked = false }: ReviewModeProps) {
    const { user, driveAccessToken } = useAuth();
    const [currentIndex, setCurrentIndex] = useState(0);
    const [showOverview, setShowOverview] = useState(false);
    const [selectedRowIds, setSelectedRowIds] = useState<Set<string>>(new Set());
    const [showPublishWizard, setShowPublishWizard] = useState(false);
    const [wizardIncludeSent, setWizardIncludeSent] = useState(false);
    const [publishMenuOpen, setPublishMenuOpen] = useState(false);
    const publishMenuRef = useRef<HTMLDivElement>(null);
    const advanceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    // Freeze the priority-sorted row order on mount so approving an ad or
    // replying to a "Builder replied" comment never immediately re-sorts the
    // array underneath the reviewer (which used to double-jump/skip ads and
    // close the feedback popover mid-thread).
    const [orderedIds, setOrderedIds] = useState<string[]>(() =>
        [...campaign.rows].sort((a, b) => getRowPriority(a) - getRowPriority(b)).map(r => r.id)
    );
    const rows = useMemo(() => {
        const byId = new Map(campaign.rows.map(r => [r.id, r]));
        const inOrder = orderedIds.map(id => byId.get(id)).filter((r): r is AdRow => !!r);
        const seen = new Set(inOrder.map(r => r.id));
        const additions = campaign.rows.filter(r => !seen.has(r.id));
        return [...inOrder, ...additions];
    }, [campaign.rows, orderedIds]);
    // Keep orderedIds tidy if rows are added/removed externally
    const rowIdKey = campaign.rows.map(r => r.id).join(',');
    const [seenRowIdKey, setSeenRowIdKey] = useState(rowIdKey);
    if (rowIdKey !== seenRowIdKey) {
        setSeenRowIdKey(rowIdKey);
        const present = new Set(campaign.rows.map(r => r.id));
        const kept = orderedIds.filter(id => present.has(id));
        const keptSet = new Set(kept);
        const added = campaign.rows.filter(r => !keptSet.has(r.id)).map(r => r.id);
        setOrderedIds([...kept, ...added]);
    }

    const totalRows = rows.length;
    const safeIndex = totalRows > 0 ? Math.min(currentIndex, totalRows - 1) : 0;
    const currentRow = rows[safeIndex];

    // Close Publish/Republish dropdown on click outside or Escape
    useEffect(() => {
        if (!publishMenuOpen) return;
        const onDown = (e: MouseEvent) => {
            if (publishMenuRef.current && !publishMenuRef.current.contains(e.target as Node)) {
                setPublishMenuOpen(false);
            }
        };
        const onKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape') setPublishMenuOpen(false);
        };
        document.addEventListener('mousedown', onDown);
        document.addEventListener('keydown', onKey);
        return () => {
            document.removeEventListener('mousedown', onDown);
            document.removeEventListener('keydown', onKey);
        };
    }, [publishMenuOpen]);

    useEffect(() => () => {
        if (advanceTimerRef.current) clearTimeout(advanceTimerRef.current);
    }, []);

    // Count review statuses
    const reviewedCount = rows.filter(r => r.reviewStatus === 'reviewed').length;
    const builderRespondedCount = rows.filter(r => {
        const comments = r.comments || [];
        const lastComment = comments.length > 0 ? comments[comments.length - 1] : null;
        return lastComment?.author === 'builder' && r.reviewStatus !== 'reviewed';
    }).length;
    const pendingCount = totalRows - reviewedCount;

    // Get reviewed rows for selection — only approved rows may be selected for publishing
    const reviewedRows = useMemo(() => rows.filter(r => r.reviewStatus === 'reviewed'), [rows]);
    const selectedAds = useMemo(() =>
        reviewedRows.filter(r => selectedRowIds.has(r.id)),
        [reviewedRows, selectedRowIds]
    );

    // Selection handlers
    const toggleRowSelection = useCallback((rowId: string) => {
        setSelectedRowIds(prev => {
            const next = new Set(prev);
            if (next.has(rowId)) {
                next.delete(rowId);
            } else {
                next.add(rowId);
            }
            return next;
        });
    }, []);

    const selectAllReviewed = useCallback(() => {
        setSelectedRowIds(new Set(reviewedRows.map(r => r.id)));
    }, [reviewedRows]);

    // The header's Publish / Republish actions:
    const readyRows = useMemo(() => reviewedRows.filter(r => !r.lastPublishedAt), [reviewedRows]);
    const publishedReviewedRows = useMemo(() => reviewedRows.filter(r => !!r.lastPublishedAt), [reviewedRows]);
    // Header-launched selections clear when the wizard closes.
    const [publishingFromHeader, setPublishingFromHeader] = useState(false);
    const openHeaderWizard = useCallback((targetRows: AdRow[], includeSent: boolean) => {
        if (targetRows.length === 0) return;
        setPublishMenuOpen(false);
        setSelectedRowIds(new Set(targetRows.map(r => r.id)));
        setWizardIncludeSent(includeSent);
        setPublishingFromHeader(true);
        setShowPublishWizard(true);
    }, []);
    const publishReady = useCallback(() => {
        openHeaderWizard(readyRows, false);
    }, [openHeaderWizard, readyRows]);
    const closePublishWizard = useCallback(() => {
        setShowPublishWizard(false);
        setWizardIncludeSent(false);
        if (publishingFromHeader) {
            setSelectedRowIds(new Set());
            setPublishingFromHeader(false);
        }
    }, [publishingFromHeader]);

    const clearSelection = useCallback(() => {
        setSelectedRowIds(new Set());
    }, []);

    // Called by the wizard once Meta has answered.
    const handlePublishComplete = useCallback((results: AdPublishResult[]) => {
        const now = new Date().toISOString();
        const updates: Record<string, Partial<AdRow>> = {};
        for (const result of results) {
            if (result.success) updates[result.rowId] = { lastPublishedAt: now, metaAdId: result.metaAdId };
        }
        if (Object.keys(updates).length > 0) onUpdateRows(updates, { saveNow: true });
    }, [onUpdateRows]);

    // Navigation handlers (cancel any pending auto-advance timer)
    const cancelAdvance = useCallback(() => {
        if (advanceTimerRef.current) {
            clearTimeout(advanceTimerRef.current);
            advanceTimerRef.current = null;
        }
    }, []);

    const goToPrev = useCallback(() => {
        cancelAdvance();
        setCurrentIndex(prev => (prev - 1 + totalRows) % totalRows);
    }, [totalRows, cancelAdvance]);

    const goToNext = useCallback(() => {
        cancelAdvance();
        setCurrentIndex(prev => (prev + 1) % totalRows);
    }, [totalRows, cancelAdvance]);

    const anyModalOpen = showPublishWizard || shortcutsDisabled;

    // Keyboard navigation — disabled while modals are open or modifier keys are held
    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            if (anyModalOpen) return;
            if (e.metaKey || e.ctrlKey || e.altKey) return;
            const t = e.target as HTMLElement | null;
            if (t?.closest?.('input, textarea, select, [contenteditable="true"]')) return;
            if (e.key === 'ArrowLeft') goToPrev();
            if (e.key === 'ArrowRight') goToNext();
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [goToPrev, goToNext, anyModalOpen]);

    // Auto-advance cleanly to the actual next ad after approving
    const handleUpdateRow = useCallback((rowId: string, updates: Partial<AdRow>) => {
        onUpdateRow(rowId, updates);
        if (updates.reviewStatus && updates.reviewStatus !== 'reviewed') {
            setSelectedRowIds(prev => {
                if (!prev.has(rowId)) return prev;
                const next = new Set(prev);
                next.delete(rowId);
                return next;
            });
        }
        if (updates.reviewStatus === 'reviewed' && safeIndex < totalRows - 1) {
            cancelAdvance();
            advanceTimerRef.current = setTimeout(() => {
                advanceTimerRef.current = null;
                setCurrentIndex(prev => Math.min(prev + 1, totalRows - 1));
            }, 350);
        }
    }, [onUpdateRow, safeIndex, totalRows, cancelAdvance]);

    // Keep index in bounds if rows change (state adjustment during render)
    if (currentIndex >= totalRows && totalRows > 0) {
        setCurrentIndex(totalRows - 1);
    }

    if (totalRows === 0) {
        return (
            <div className="flex-1 flex items-center justify-center bg-background">
                <div className="text-center">
                    <p className="text-foreground-muted text-lg">No ads to review</p>
                    <p className="text-foreground-subtle text-sm mt-2">
                        Add ads in Build first
                    </p>
                </div>
            </div>
        );
    }

    return (
        <div className="flex-1 flex flex-col bg-background overflow-hidden">
            {/* Header */}
            <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-3 border-b border-border-hover bg-background-secondary flex-shrink-0">
                <div className="flex flex-wrap items-center gap-2 text-xs font-medium">
                    {builderRespondedCount > 0 && (
                        <span className="flex items-center gap-1.5 px-2.5 py-1 rounded-full border border-purple-400/50 bg-purple-500/15 text-purple-200">
                            <MessageSquare className="w-3.5 h-3.5" />
                            Builder replied <b className="text-white tabular-nums">{builderRespondedCount}</b>
                        </span>
                    )}
                    <span className="flex items-center gap-1.5 px-2.5 py-1 rounded-full border border-border-hover bg-background text-foreground-muted">
                        To review <b className="text-foreground tabular-nums">{pendingCount}</b>
                    </span>
                    <span className="flex items-center gap-1.5 px-2.5 py-1 rounded-full border border-emerald-500/45 bg-emerald-500/10 text-emerald-300">
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        Reviewed <b className="text-white tabular-nums">{reviewedCount}</b>
                    </span>
                </div>
                <div className="flex items-center gap-3 min-w-0">
                    <div className="flex items-stretch h-9 min-w-0 max-w-[28rem] rounded-lg border border-border-hover bg-background-tertiary overflow-hidden">
                        <button
                            onClick={goToPrev}
                            disabled={totalRows <= 1}
                            className="shrink-0 flex items-center gap-1 pl-2 pr-2.5 border-r border-border-hover bg-surface-tertiary text-xs font-medium text-foreground hover:bg-background-secondary disabled:text-foreground-subtle/50 transition-colors"
                            title="Previous ad (←)"
                        >
                            <ChevronLeft className="w-4 h-4" /> Back
                        </button>
                        <button
                            onClick={() => setShowOverview(!showOverview)}
                            aria-expanded={showOverview}
                            title="All ads in this campaign"
                            className={`min-w-0 flex items-center gap-2 px-3 text-xs font-medium transition-colors ${showOverview ? 'bg-background-secondary text-foreground' : 'text-foreground hover:bg-background-secondary'}`}
                        >
                            <Grid3X3 className="w-3.5 h-3.5 shrink-0 text-foreground-subtle" />
                            <span className="truncate">
                                {String(currentIndex + 1).padStart(2, '0')} · {rows[currentIndex]?.angleName || 'Untitled'}
                            </span>
                            <span className="shrink-0 text-foreground-subtle tabular-nums">{currentIndex + 1} of {totalRows}</span>
                            <ChevronDown className={`w-3.5 h-3.5 shrink-0 transition-transform ${showOverview ? 'rotate-180' : ''}`} />
                        </button>
                        <button
                            onClick={goToNext}
                            disabled={totalRows <= 1}
                            className="shrink-0 flex items-center gap-1 pl-2.5 pr-2 border-l border-border-hover bg-surface-tertiary text-xs font-medium text-foreground hover:bg-background-secondary disabled:text-foreground-subtle/50 transition-colors"
                            title="Next ad (→)"
                        >
                            Next <ChevronRight className="w-4 h-4" />
                        </button>
                    </div>
                    {currentRow && (
                        <ReviewActions
                            row={currentRow}
                            onUpdateRow={handleUpdateRow}
                            userName={user?.displayName || undefined}
                            shortcutsDisabled={anyModalOpen}
                        />
                    )}
                    {reviewedRows.length > 0 && !publishLocked && (
                        <div ref={publishMenuRef} className="relative flex items-stretch shrink-0">
                            {readyRows.length > 0 ? (
                                <>
                                    <button
                                        onClick={publishReady}
                                        title="Publish the reviewed ads that haven't been sent to Meta yet. They go in paused."
                                        className={`h-9 flex items-center gap-1.5 px-3 text-sm font-semibold text-white bg-gradient-to-r from-cyan-500 to-teal-500 hover:from-cyan-400 hover:to-teal-400 transition-colors ${publishedReviewedRows.length > 0 || reviewedRows.length > 1 ? 'rounded-l-lg' : 'rounded-lg'}`}
                                    >
                                        <Upload className="w-4 h-4" />
                                        Publish {readyRows.length} reviewed
                                    </button>
                                    {(publishedReviewedRows.length > 0 || reviewedRows.length > 1) && (
                                        <button
                                            onClick={() => setPublishMenuOpen(o => !o)}
                                            aria-haspopup="menu"
                                            aria-expanded={publishMenuOpen}
                                            aria-label="More publish options"
                                            title="More publish and republish options"
                                            className="h-9 px-2 rounded-r-lg border-l border-white/25 bg-teal-500 hover:bg-teal-400 text-white transition-colors"
                                        >
                                            <ChevronDown className={`w-4 h-4 transition-transform ${publishMenuOpen ? 'rotate-180' : ''}`} />
                                        </button>
                                    )}
                                </>
                            ) : (
                                <button
                                    onClick={() => setPublishMenuOpen(o => !o)}
                                    aria-haspopup="menu"
                                    aria-expanded={publishMenuOpen}
                                    title="All reviewed ads are published — open to republish as new paused ads"
                                    className="h-9 flex items-center gap-1.5 px-3 rounded-lg border border-cyan-400/50 bg-cyan-500/15 hover:bg-cyan-500/25 text-cyan-200 text-sm font-semibold transition-colors"
                                >
                                    <RotateCcw className="w-3.5 h-3.5" />
                                    Republish
                                    <ChevronDown className={`w-4 h-4 transition-transform ${publishMenuOpen ? 'rotate-180' : ''}`} />
                                </button>
                            )}

                            {publishMenuOpen && (
                                <div
                                    role="menu"
                                    className="absolute right-0 top-full mt-2 z-50 w-72 p-1 rounded-xl border border-border-hover bg-background-secondary shadow-2xl"
                                >
                                    {currentRow?.reviewStatus === 'reviewed' && (
                                        <button
                                            role="menuitem"
                                            onClick={() => openHeaderWizard([currentRow], !!currentRow.lastPublishedAt)}
                                            className="w-full flex items-center gap-2 px-3 py-2 rounded-lg text-left text-sm text-foreground hover:bg-background-tertiary transition-colors"
                                        >
                                            {currentRow.lastPublishedAt ? (
                                                <RotateCcw className="w-4 h-4 text-cyan-400 shrink-0" />
                                            ) : (
                                                <Upload className="w-4 h-4 text-cyan-400 shrink-0" />
                                            )}
                                            <span className="truncate">
                                                {currentRow.lastPublishedAt ? 'Republish this ad' : 'Publish this ad only'}
                                            </span>
                                        </button>
                                    )}
                                    {publishedReviewedRows.length > 0 && (
                                        <button
                                            role="menuitem"
                                            onClick={() => openHeaderWizard(reviewedRows, true)}
                                            className="w-full flex items-center gap-2 px-3 py-2 rounded-lg text-left text-sm text-foreground hover:bg-background-tertiary transition-colors"
                                        >
                                            <RotateCcw className="w-4 h-4 text-blue-400 shrink-0" />
                                            <span>
                                                {readyRows.length > 0
                                                    ? `Publish all ${reviewedRows.length} reviewed (incl. ${publishedReviewedRows.length} published)`
                                                    : `Republish all ${reviewedRows.length} reviewed`}
                                            </span>
                                        </button>
                                    )}
                                    <button
                                        role="menuitem"
                                        onClick={() => { setPublishMenuOpen(false); setShowOverview(true); }}
                                        className="w-full flex items-center gap-2 px-3 py-2 rounded-lg text-left text-sm text-foreground-muted hover:text-foreground hover:bg-background-tertiary transition-colors"
                                    >
                                        <Grid3X3 className="w-4 h-4 shrink-0" />
                                        <span>{readyRows.length > 0 ? 'Pick ads in Overview…' : 'Pick ads to republish…'}</span>
                                    </button>
                                    <p className="px-3 py-1.5 text-[11px] text-foreground-subtle border-t border-border/60 mt-1">
                                        Republishing creates new PAUSED ads in Meta.
                                    </p>
                                </div>
                            )}
                        </div>
                    )}
                </div>
            </div>

            {/* Thumbnail Overview Dropdown */}
            <AnimatePresence>
                {showOverview && (
                    <motion.div
                        initial={{ height: 0, opacity: 0 }}
                        animate={{ height: 'auto', opacity: 1 }}
                        exit={{ height: 0, opacity: 0 }}
                        transition={{ duration: 0.2 }}
                        className="overflow-hidden border-b border-border bg-background-secondary"
                    >
                        <div className="p-6">
                            {/* Selection controls */}
                            {reviewedCount > 0 && (
                                <div className="flex items-center gap-4 mb-4">
                                    <button
                                        onClick={selectAllReviewed}
                                        className="text-sm text-accent-primary hover:underline"
                                    >
                                        Select all reviewed ({reviewedCount})
                                    </button>
                                    {selectedRowIds.size > 0 && (
                                        <button
                                            onClick={clearSelection}
                                            className="text-sm text-foreground-muted hover:text-foreground"
                                        >
                                            Clear selection
                                        </button>
                                    )}
                                </div>
                            )}
                            <div className="grid grid-cols-8 gap-4 max-h-72 overflow-y-auto overflow-x-visible py-2 px-2">
                                {rows.map((row, idx) => {
                                    const asset = row.assets[0];
                                    const isReviewed = row.reviewStatus === 'reviewed';
                                    const comments = row.comments || [];
                                    const lastComment = comments.length > 0 ? comments[comments.length - 1] : null;
                                    const lastFromBuilder = lastComment?.author === 'builder';
                                    const needsChanges = row.reviewStatus === 'needs_changes';
                                    const isCurrent = idx === currentIndex;
                                    const isPending = !isReviewed && !needsChanges && !lastFromBuilder;
                                    const isSelected = selectedRowIds.has(row.id);

                                    // Ad type badge config
                                    const adTypesConfig = mergeAdTypes(globalSettings?.adTypes);
                                    const currentTypeIndex = adTypesConfig.findIndex(t => t.id === row.adType);
                                    const currentType = currentTypeIndex >= 0 ? adTypesConfig[currentTypeIndex] : null;
                                    const adTypeLabel = currentType?.displayName || row.adType || '';
                                    const badgeColors = [
                                        'bg-blue-500/90', 'bg-emerald-500/90', 'bg-purple-500/90', 'bg-pink-500/90',
                                        'bg-amber-500/90', 'bg-cyan-500/90', 'bg-rose-500/90', 'bg-indigo-500/90',
                                    ];
                                    const badgeBg = currentType
                                        ? badgeColors[Math.max(AD_TYPE_COLORS.findIndex(c => c.id === currentType.color), 0)]
                                        : 'bg-gray-500/90';

                                    return (
                                        <div
                                            key={row.id}
                                            className={`relative rounded-md overflow-visible border-[3px] transition-all origin-center aspect-[4/3] ${isCurrent
                                                ? 'scale-[1.08] shadow-lg shadow-white/25 z-10 ring-2 ring-white/30'
                                                : 'hover:scale-105'
                                                } ${isSelected
                                                    ? 'border-cyan-400 ring-2 ring-cyan-400/50'
                                                    : isReviewed
                                                        ? 'border-accent-success'
                                                        : lastFromBuilder
                                                            ? 'border-purple-500'
                                                            : needsChanges
                                                                ? 'border-amber-500'
                                                                : 'border-foreground-subtle/40 hover:border-foreground-muted'
                                                }`}
                                        >
                                            {/* Click overlay for navigation */}
                                            <button
                                                onClick={() => setCurrentIndex(idx)}
                                                className="absolute inset-0 z-10"
                                            />
                                            {/* Thumbnail */}
                                            <div className="absolute inset-0 bg-black z-0 rounded-[3px] overflow-hidden">
                                                {asset ? (
                                                    <img
                                                        src={asset.permanentThumbnailUrl || asset.cachedThumbnail || asset.thumbnailUrl}
                                                        alt={row.angleName || `Ad ${idx + 1}`}
                                                        className="w-full h-full object-cover"
                                                    />
                                                ) : (
                                                    <div className="w-full h-full flex items-center justify-center bg-background-tertiary">
                                                        <ImageIcon className="w-4 h-4 text-foreground-subtle" />
                                                    </div>
                                                )}
                                            </div>

                                            {/* Ad Type badge - bottom center, outside thumbnail bounds */}
                                            {adTypeLabel && (
                                                <span className={`absolute -bottom-2.5 left-1/2 -translate-x-1/2 z-30 px-2 py-0.5 rounded-full text-[9px] font-semibold whitespace-nowrap ${badgeBg} text-white shadow-sm`}>
                                                    {adTypeLabel}
                                                </span>
                                            )}

                                            {/* Name overlay */}
                                            <div className="absolute bottom-0 left-0 right-0 bg-gradient-to-t from-black/90 via-black/60 to-transparent p-2 pt-4 rounded-b-[3px]">
                                                <div className="flex items-center gap-1.5">
                                                    <span className="w-5 h-5 flex items-center justify-center rounded bg-white/20 text-white text-[10px] font-bold flex-shrink-0">
                                                        {String(idx + 1).padStart(2, '0')}
                                                    </span>
                                                    <p className="text-xs font-semibold text-white truncate">
                                                        {row.angleName || 'Untitled'}
                                                    </p>
                                                </div>
                                            </div>

                                            {/* Status indicators */}
                                            <div className="absolute top-1 right-1 flex flex-col gap-0.5 z-20">
                                                {row.lastPublishedAt && (
                                                    <span className="flex items-center gap-0.5 px-1.5 py-0.5 rounded-full bg-blue-500/90 backdrop-blur-sm text-white text-[10px] font-medium">
                                                        <Send className="w-2.5 h-2.5" />
                                                    </span>
                                                )}
                                                {isReviewed && (
                                                    <span className="flex items-center gap-0.5 px-1.5 py-0.5 rounded-full bg-accent-success/90 backdrop-blur-sm text-white text-[10px] font-medium">
                                                        <CheckCircle2 className="w-2.5 h-2.5" />
                                                    </span>
                                                )}
                                                {lastFromBuilder && !isReviewed && (
                                                    <span className="flex items-center gap-0.5 px-1.5 py-0.5 rounded-full bg-purple-500/90 backdrop-blur-sm text-white text-[10px] font-medium animate-pulse">
                                                        <MessageSquare className="w-2 h-2" />
                                                    </span>
                                                )}
                                                {needsChanges && !lastFromBuilder && (
                                                    <span className="flex items-center gap-0.5 px-1.5 py-0.5 rounded-full bg-amber-500/90 backdrop-blur-sm text-white text-[10px] font-medium">
                                                        <AlertCircle className="w-2 h-2" />
                                                    </span>
                                                )}
                                            </div>
                                            {isPending && (
                                                <div className="absolute top-1 right-1 w-4 h-4 rounded-full bg-foreground-subtle/50 flex items-center justify-center">
                                                    <div className="w-2 h-2 rounded-full bg-white/60" />
                                                </div>
                                            )}

                                            {isCurrent && (
                                                <div className="absolute top-6 right-1 px-1 py-0.5 bg-accent-primary rounded text-[8px] font-bold text-white z-10">
                                                    NOW
                                                </div>
                                            )}

                                            {/* Selection checkbox for reviewed ads - top left */}
                                            {isReviewed && (
                                                <button
                                                    onClick={(e) => {
                                                        e.stopPropagation();
                                                        toggleRowSelection(row.id);
                                                    }}
                                                    className="absolute top-1 left-1 z-20 p-0.5 rounded bg-black/60 hover:bg-black/80 transition-colors"
                                                >
                                                    {isSelected ? (
                                                        <CheckSquare className="w-4 h-4 text-cyan-400" />
                                                    ) : (
                                                        <Square className="w-4 h-4 text-white/70" />
                                                    )}
                                                </button>
                                            )}
                                        </div>
                                    );
                                })}
                            </div>
                        </div>
                    </motion.div>
                )}
            </AnimatePresence>

            {/* Carousel Container — scrolls vertically for tall cards while keeping header & dots pinned */}
            <div className="flex-1 min-h-0 flex items-start justify-center relative overflow-y-auto overflow-x-hidden px-4 py-4">
                {/* Cards Container */}
                <div className="flex items-center justify-center w-full max-w-4xl xl:max-w-6xl relative my-auto">
                    {/* Previous card (blurred peek) */}
                    {safeIndex > 0 && (
                        <div
                            key={`prev-${rows[safeIndex - 1].id}`}
                            className="absolute left-0 -translate-x-[85%] scale-75 blur-sm opacity-30 pointer-events-none"
                        >
                            <MiniCard row={rows[safeIndex - 1]} />
                        </div>
                    )}

                    {/* Current card */}
                    <AnimatePresence mode="wait">
                        <motion.div
                            key={currentRow.id}
                            initial={{ opacity: 0, scale: 0.96 }}
                            animate={{ opacity: 1, scale: 1 }}
                            exit={{ opacity: 0, scale: 0.96 }}
                            transition={{ duration: 0.2 }}
                            className="w-full max-w-2xl xl:max-w-5xl"
                        >
                            <ReviewCard
                                row={currentRow}
                                index={safeIndex}
                                globalSettings={globalSettings}
                                driveAccessToken={driveAccessToken}
                            />
                        </motion.div>
                    </AnimatePresence>

                    {/* Next card (blurred peek) */}
                    {safeIndex < totalRows - 1 && (
                        <div
                            key={`next-${rows[safeIndex + 1].id}`}
                            className="absolute right-0 translate-x-[85%] scale-75 blur-sm opacity-30 pointer-events-none"
                        >
                            <MiniCard row={rows[safeIndex + 1]} />
                        </div>
                    )}
                </div>
            </div>

            {/* Progress dots */}
            <div className="flex items-center justify-center gap-1.5 py-3 border-t border-border bg-background-secondary">
                {rows.map((row, idx) => {
                    const isReviewed = row.reviewStatus === 'reviewed';
                    const comments = row.comments || [];
                    const lastComment = comments.length > 0 ? comments[comments.length - 1] : null;
                    const lastFromBuilder = lastComment?.author === 'builder' && !isReviewed;

                    return (
                        <button
                            key={row.id}
                            onClick={() => setCurrentIndex(idx)}
                            className={`w-2 h-2 rounded-full transition-all ${idx === currentIndex
                                ? 'w-6 bg-accent-primary'
                                : isReviewed
                                    ? 'bg-accent-success'
                                    : lastFromBuilder
                                        ? 'bg-purple-500'
                                        : 'bg-foreground-subtle hover:bg-foreground-muted'
                                }`}
                            title={row.angleName || `Ad ${idx + 1}`}
                        />
                    );
                })}
            </div>

            {/* Selection Action Bar */}
            <AnimatePresence>
                {selectedRowIds.size > 0 && !publishingFromHeader && !publishLocked && (
                    <motion.div
                        initial={{ y: 100, opacity: 0 }}
                        animate={{ y: 0, opacity: 1 }}
                        exit={{ y: 100, opacity: 0 }}
                        className="fixed bottom-6 left-1/2 -translate-x-1/2 z-40 flex items-center gap-4 px-6 py-3 rounded-full bg-background-secondary/95 backdrop-blur-sm border-2 border-cyan-400/60 shadow-[0_0_30px_rgba(34,211,238,0.4),0_4px_20px_rgba(0,0,0,0.5)]"
                    >
                        <span className="text-sm text-foreground">
                            {selectedRowIds.size} ad{selectedRowIds.size !== 1 ? 's' : ''} selected
                        </span>
                        <button
                            onClick={clearSelection}
                            className="text-sm text-foreground-muted hover:text-foreground"
                        >
                            Clear
                        </button>
                        <button
                            onClick={() => {
                                setWizardIncludeSent(selectedAds.length > 0 && selectedAds.every(a => !!a.lastPublishedAt));
                                setShowPublishWizard(true);
                            }}
                            className="flex items-center gap-2 px-5 py-2.5 rounded-lg bg-gradient-to-r from-cyan-500 to-teal-500 text-white font-semibold hover:from-cyan-400 hover:to-teal-400 transition-all shadow-[0_0_20px_rgba(34,211,238,0.5)] hover:shadow-[0_0_30px_rgba(34,211,238,0.7)] animate-pulse"
                        >
                            <Upload className="w-4 h-4" />
                            Publish Selected
                        </button>
                    </motion.div>
                )}
            </AnimatePresence>

            {/* Publish Wizard Modal */}
            <PublishWizard
                isOpen={showPublishWizard}
                onClose={closePublishWizard}
                selectedAds={selectedAds}
                campaignName={campaign.name || 'Untitled Campaign'}
                driveFolderUrl={campaign.brief?.driveFolderUrl}
                globalSettings={globalSettings}
                defaultIncludeSent={wizardIncludeSent}
                onPublishComplete={handlePublishComplete}
            />
        </div>
    );
}
