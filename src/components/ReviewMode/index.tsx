'use client';

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { CheckCircle2, MessageSquare, AlertCircle, ChevronLeft, ChevronRight, Film, Image as ImageIcon, Send, X, Link2, Copy, Check, Grid3X3, ChevronDown, Upload, Square, CheckSquare, CloudOff, RotateCcw } from 'lucide-react';
import { Campaign, AdRow, CTA_OPTIONS, DEFAULT_AD_TYPES, GlobalPromptSettings, mergeAdTypes, AD_TYPE_COLORS } from '@/types';
import { isSingleAdType } from '@/types/ad-types';
import { useAuth } from '@/components/AuthContext';
import { CarouselPairingHint } from '@/components/CarouselPairingHint';
import { MediaStacks } from '@/components/MediaStacks';
import { SingleSizes } from '@/components/SingleSizes';
import { shapeLabel } from '@/lib/meta/multiMedia';
import { safeHttpUrl } from '@/lib/url';
import { COPY_TYPE } from '@/components/copyType';
import { AdPreview } from './AdPreview';
import { PublishWizard, AdPublishResult } from '@/components/PublishWizard';
import { ReadyBadge } from '@/components/ReadyBadge';
import { rowIssues } from '@/lib/rowIssues';
import { ReviewActions } from './ReviewActions';

interface ReviewModeProps {
    campaign: Campaign;
    onUpdateRow: (rowId: string, updates: Partial<AdRow>) => void;
    /** Several rows in one update; `saveNow` skips the save debounce. */
    onUpdateRows: (updates: Record<string, Partial<AdRow>>, opts?: { saveNow?: boolean }) => void;
    globalSettings: GlobalPromptSettings;
    /** Disable Review keyboard shortcuts while an outer modal (e.g. Settings) is open. */
    shortcutsDisabled?: boolean;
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

export function ReviewMode({ campaign, onUpdateRow, onUpdateRows, globalSettings, shortcutsDisabled = false }: ReviewModeProps) {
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

    // Get reviewed rows for selection
    const reviewedRows = useMemo(() => rows.filter(r => r.reviewStatus === 'reviewed'), [rows]);
    const selectedAds = useMemo(() =>
        rows.filter(r => selectedRowIds.has(r.id)),
        [rows, selectedRowIds]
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
                    {reviewedRows.length > 0 && (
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
                {selectedRowIds.size > 0 && !publishingFromHeader && (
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

// Copy button with visual feedback
function CopyButton({ text }: { text: string }) {
    const [copied, setCopied] = useState(false);

    const handleCopy = async () => {
        await navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
    };

    return (
        <button
            onClick={handleCopy}
            className="p-1.5 rounded-lg bg-background-tertiary hover:bg-background-secondary text-foreground-muted hover:text-foreground transition-colors flex-shrink-0"
            title="Copy to clipboard"
        >
            {copied ? <Check className="w-4 h-4 text-accent-success" /> : <Copy className="w-4 h-4" />}
        </button>
    );
}

// Mini preview card for adjacent peek
function MiniCard({ row }: { row: AdRow }) {
    const selectedAsset = row.assets[0];
    const isReviewed = row.reviewStatus === 'reviewed';

    return (
        <div className={`w-64 rounded-xl border overflow-hidden bg-background-secondary ${isReviewed ? 'border-accent-success/50' : 'border-border'
            }`}>
            <div className="aspect-[4/3] bg-black">
                {selectedAsset ? (
                    <img
                        src={selectedAsset.permanentThumbnailUrl || selectedAsset.cachedThumbnail || selectedAsset.thumbnailUrl}
                        alt={selectedAsset.name}
                        className="w-full h-full object-contain"
                    />
                ) : (
                    <div className="w-full h-full flex items-center justify-center">
                        <ImageIcon className="w-6 h-6 text-foreground-subtle" />
                    </div>
                )}
            </div>
        </div>
    );
}

interface ReviewCardProps {
    row: AdRow;
    index: number;
    globalSettings?: {
        adTypes?: typeof DEFAULT_AD_TYPES;
    };
    driveAccessToken?: string | null;
}

function ReviewCard({ row, index, globalSettings, driveAccessToken }: ReviewCardProps) {
    const [rawAssetIndex, setSelectedAssetIndex] = useState(0);
    const [isPlayingVideo, setIsPlayingVideo] = useState(false);
    const selectedAssetIndex = row.assets.length > 0 ? Math.min(rawAssetIndex, row.assets.length - 1) : 0;

    // Reset video playback when switching assets (state adjustment during render)
    const [prevAssetKey, setPrevAssetKey] = useState<string>(`${row.id}:${selectedAssetIndex}`);
    const assetKey = `${row.id}:${selectedAssetIndex}`;
    if (assetKey !== prevAssetKey) {
        setPrevAssetKey(assetKey);
        setIsPlayingVideo(false);
    }

    const selectedAsset = row.assets[selectedAssetIndex] || row.assets[0];
    // A single ad's sizes are picked from the Sizes panel instead
    const hasMultipleAssets = !isSingleAdType(row.adType) && row.assets.length > 1;

    // Carousels publish only Primary Text 1 (the message above all cards)
    const filledPrimaryTexts = (row.adType === 'carousel'
        ? row.slots.primaryTexts.slice(0, 1)
        : row.slots.primaryTexts
    ).filter(Boolean);
    // Carousel headlines render positionally (Card N = Headline N) so the
    // reviewer sees the deck exactly as it will publish, blanks included
    const isCarouselRow = row.adType === 'carousel';
    const displayHeadlines = isCarouselRow
        ? row.slots.headlines.slice(0, row.assets.length)
        : row.slots.headlines.filter(Boolean);
    const filledHeadlineCount = displayHeadlines.filter(Boolean).length;

    const isReviewed = row.reviewStatus === 'reviewed';
    const needsChanges = row.reviewStatus === 'needs_changes';

    // Comment helpers
    const comments = row.comments || [];
    const hasComments = comments.length > 0;
    const lastComment = hasComments ? comments[comments.length - 1] : null;
    const lastCommentFromBuilder = lastComment?.author === 'builder';
    // The ready check, and the panel look shared by the copy, URL and feedback sections
    const issues = useMemo(() => rowIssues(row), [row]);
    const panel = 'rounded-xl border border-border bg-background/50 overflow-hidden';
    const panelHead = 'flex items-center gap-1.5 px-3 py-2 border-b border-border bg-background-tertiary text-xs font-semibold uppercase tracking-wider';

    // The media area, shown inside the ad preview
    const media = (
        <div className="relative bg-black" style={{ maxHeight: '400px' }}>
            {selectedAsset ? (
                isPlayingVideo && selectedAsset.type === 'video' && selectedAsset.driveFileId && driveAccessToken ? (
                    /* Video player — only shown after user clicks play */
                    <div className="relative">
                        <video
                            key={selectedAsset.driveFileId}
                            src={`/api/video-proxy?fileId=${selectedAsset.driveFileId}`}
                            poster={selectedAsset.permanentThumbnailUrl || selectedAsset.cachedThumbnail || selectedAsset.thumbnailUrl}
                            controls
                            autoPlay
                            muted
                            playsInline
                            className="w-full object-contain"
                            style={{ maxHeight: '400px' }}
                        />
                        <button
                            onClick={() => setIsPlayingVideo(false)}
                            className="absolute top-2 right-2 p-1 rounded-full bg-black/70 hover:bg-black/90 text-white transition-colors z-10"
                            title="Stop preview"
                        >
                            <X className="w-4 h-4" />
                        </button>
                    </div>
                ) : (
                    /* Thumbnail view — default for all assets */
                    <div className="relative group">
                        {(selectedAsset.permanentThumbnailUrl || selectedAsset.cachedThumbnail || selectedAsset.thumbnailUrl) ? (
                            <img
                                src={selectedAsset.permanentThumbnailUrl || selectedAsset.cachedThumbnail || selectedAsset.thumbnailUrl}
                                alt={selectedAsset.name}
                                className="w-full object-contain"
                                style={{ maxHeight: '400px' }}
                            />
                        ) : selectedAsset.type === 'video' ? (
                            <div className="flex items-center justify-center" style={{ height: '300px' }}>
                                <Film className="w-12 h-12 text-foreground-subtle" />
                            </div>
                        ) : (
                            <div className="flex items-center justify-center" style={{ height: '300px' }}>
                                <ImageIcon className="w-12 h-12 text-foreground-subtle" />
                            </div>
                        )}
                        {/* Play button overlay for videos when Drive is connected */}
                        {selectedAsset.type === 'video' && selectedAsset.driveFileId && driveAccessToken && (
                            <button
                                onClick={() => setIsPlayingVideo(true)}
                                className="absolute inset-0 flex items-center justify-center bg-black/20 opacity-0 group-hover:opacity-100 transition-opacity"
                                title="Play video"
                            >
                                <div className="w-14 h-14 rounded-full bg-white/90 flex items-center justify-center shadow-lg">
                                    <Film className="w-7 h-7 text-black" />
                                </div>
                            </button>
                        )}
                        {/* Amber nudge for videos when Drive is NOT connected */}
                        {selectedAsset.type === 'video' && selectedAsset.driveFileId && !driveAccessToken && (
                            <div className="group/nudge absolute bottom-3 left-1/2 -translate-x-1/2 flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-amber-500/90 backdrop-blur-sm text-white text-xs font-medium z-[3] cursor-default shadow-lg">
                                <CloudOff className="w-3.5 h-3.5" />
                                Connect Drive to preview
                                <span className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 px-2 py-1 rounded bg-black/90 text-white text-[10px] whitespace-nowrap opacity-0 group-hover/nudge:opacity-100 transition-opacity pointer-events-none">
                                    Go to Settings → Connections
                                </span>
                            </div>
                        )}
                    </div>
                )
            ) : (
                <div className="flex items-center justify-center" style={{ height: '200px' }}>
                    <ImageIcon className="w-12 h-12 text-foreground-subtle" />
                </div>
            )}
        </div>
    );

    return (
        <div
            className={`rounded-xl border-[3px] overflow-hidden bg-background-secondary shadow-xl ${isReviewed
                ? 'border-accent-success'
                : lastCommentFromBuilder
                    ? 'border-purple-500 ring-2 ring-purple-500/30'
                    : needsChanges
                        ? 'border-amber-500'
                        : 'border-border'
                }`}
        >
            {/* === Zone 1: Header Bar === */}
            <div className="flex items-center justify-between px-4 py-2 bg-background-tertiary border-b border-border">
                {/* Left: Ad Type badge */}
                {(() => {
                    const adTypesConfig = mergeAdTypes(globalSettings?.adTypes);
                    const currentTypeIndex = adTypesConfig.findIndex(t => t.id === row.adType);
                    const currentType = currentTypeIndex >= 0 ? adTypesConfig[currentTypeIndex] : null;
                    const displayName = currentType?.displayName || (row.adType ? 'Unknown' : 'No Type');

                    const bgColors = [
                        'bg-blue-500/90', 'bg-emerald-500/90', 'bg-purple-500/90', 'bg-pink-500/90',
                        'bg-amber-500/90', 'bg-cyan-500/90', 'bg-rose-500/90', 'bg-indigo-500/90',
                    ];
                    const bgClass = currentType
                        ? bgColors[Math.max(AD_TYPE_COLORS.findIndex(c => c.id === currentType.color), 0)]
                        : 'bg-gray-500/90';

                    return (
                        <span className="flex items-center gap-1.5">
                            <span className={`px-2.5 py-1 rounded-full text-xs font-medium flex items-center gap-1.5 ${bgClass} text-white`}>
                                {selectedAsset?.type === 'video' ? <Film className="w-3 h-3" /> : <ImageIcon className="w-3 h-3" />}
                                {displayName}
                            </span>
                            {row.adType === 'carousel' && <CarouselPairingHint />}
                        </span>
                    );
                })()}

                {/* Right: Duration + Asset count */}
                <div className="flex items-center gap-2">
                    {selectedAsset?.type === 'video' && selectedAsset.duration && (
                        <span className="px-2 py-0.5 rounded bg-foreground-subtle/20 text-foreground-muted text-xs font-medium">
                            {Math.floor(selectedAsset.duration / 60)}:{String(Math.floor(selectedAsset.duration % 60)).padStart(2, '0')}
                        </span>
                    )}
                    {shapeLabel(selectedAsset?.dimensions) && (
                        <span className="px-2 py-0.5 rounded bg-foreground-subtle/20 text-foreground-muted text-xs">
                            {shapeLabel(selectedAsset?.dimensions)}
                        </span>
                    )}
                </div>
            </div>

            {/* The ad as Meta shows it on the left; ad name, every copy option, comments and review on the right */}
            <div className="xl:grid xl:grid-cols-[minmax(0,26rem)_minmax(0,1fr)]">
                <div className="p-4 space-y-3 bg-background/60 border-b xl:border-b-0 xl:border-r border-border">
                    <div className="max-w-md mx-auto xl:max-w-none">
                        <AdPreview key={row.id} row={row} assetIndex={selectedAssetIndex} media={media} />
                    </div>

                    {/* Asset (or carousel card) navigation */}
                    {hasMultipleAssets && (
                        <div className="flex items-center justify-center gap-1">
                            <button
                                onClick={() => setSelectedAssetIndex((prev) => (prev - 1 + row.assets.length) % row.assets.length)}
                                className="p-1 rounded hover:bg-white/10 transition-colors"
                                title={isCarouselRow ? 'Previous card' : 'Previous asset'}
                                aria-label={isCarouselRow ? 'Previous card' : 'Previous asset'}
                            >
                                <ChevronLeft className="w-4 h-4 text-foreground-muted" />
                            </button>
                            <span className="text-xs text-foreground-muted tabular-nums min-w-[4rem] text-center">
                                {isCarouselRow ? 'Card ' : ''}{selectedAssetIndex + 1} / {row.assets.length}
                            </span>
                            <button
                                onClick={() => setSelectedAssetIndex((prev) => (prev + 1) % row.assets.length)}
                                className="p-1 rounded hover:bg-white/10 transition-colors"
                                title={isCarouselRow ? 'Next card' : 'Next asset'}
                                aria-label={isCarouselRow ? 'Next card' : 'Next asset'}
                            >
                                <ChevronRight className="w-4 h-4 text-foreground-muted" />
                            </button>
                        </div>
                    )}

                    {/* Multi-media: stacks decide which shape serves where, so reviewers see them before approving */}
                    {row.adType === 'multi_media' && row.assets.length > 0 && (
                        <div className="px-3 py-3 rounded-lg bg-background-tertiary border border-border">
                            <MediaStacks
                                assets={row.assets}
                                size="lg"
                                selectedIndex={selectedAssetIndex}
                                onSelect={(i) => { setSelectedAssetIndex(i); setIsPlayingVideo(false); }}
                            />
                        </div>
                    )}

                    {/* Single ads: each size and where it goes */}
                    {isSingleAdType(row.adType) && row.assets.length > 1 && (
                        <div className="px-3 py-3 rounded-lg bg-background-tertiary border border-border">
                            <SingleSizes
                                assets={row.assets}
                                size="lg"
                                selectedIndex={selectedAssetIndex}
                                onSelect={(i) => { setSelectedAssetIndex(i); setIsPlayingVideo(false); }}
                            />
                        </div>
                    )}

                </div>

                <div className="min-w-0">
                    {/* === Zone 3: Info Bar === */}
                    <div className="flex items-center justify-between px-4 py-2.5 bg-background-tertiary border-b border-border">
                        {/* Left: Row number + Angle name */}
                        <div className="flex items-center gap-2 min-w-0 flex-1">
                            <span className="w-7 h-7 flex items-center justify-center rounded-md bg-foreground-subtle/20 text-foreground-muted text-xs font-bold flex-shrink-0">
                                {String(index + 1).padStart(2, '0')}
                            </span>
                            <h3 className="text-sm font-semibold text-foreground truncate">
                                {row.angleName || 'Untitled'}
                            </h3>
                        </div>

                        {/* Right: Status badges — Published supersedes Approved */}
                        <div className="flex items-center gap-1.5 flex-shrink-0">
                            {row.lastPublishedAt ? (
                                <span className="group relative flex items-center gap-1 px-2 py-1 rounded-full bg-blue-500/90 text-white text-[11px] font-medium">
                                    <Send className="w-3 h-3" />
                                    Published
                                    <span className="absolute bottom-full right-0 mb-2 px-2 py-1 rounded bg-black/90 text-white text-xs whitespace-nowrap opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none">
                                        Sent to Meta on {new Date(row.lastPublishedAt).toLocaleDateString()}
                                    </span>
                                </span>
                            ) : isReviewed ? (
                                <span className="group relative flex items-center gap-1 px-2 py-1 rounded-full bg-accent-success/90 text-white text-[11px] font-medium">
                                    <CheckCircle2 className="w-3 h-3" />
                                    Approved
                                    {row.approvedAt && (
                                        <span className="absolute bottom-full right-0 mb-2 px-2 py-1 rounded bg-black/90 text-white text-xs whitespace-nowrap opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none">
                                            Approved on {new Date(row.approvedAt).toLocaleDateString()}
                                        </span>
                                    )}
                                </span>
                            ) : null}
                            {lastCommentFromBuilder && !isReviewed && (
                                <span className="flex items-center gap-1 px-2 py-1 rounded-full bg-purple-500/90 text-white text-[11px] font-medium animate-pulse">
                                    <MessageSquare className="w-3 h-3" />
                                    Response
                                </span>
                            )}
                            {needsChanges && !lastCommentFromBuilder && (
                                <span className="flex items-center gap-1 px-2 py-1 rounded-full bg-amber-500/90 text-white text-[11px] font-medium">
                                    <AlertCircle className="w-3 h-3" />
                                    Changes
                                </span>
                            )}
                            <ReadyBadge issues={issues} size="sm" />
                        </div>
                    </div>

                    {/* Generated Ad Name - for reviewer verification */}
                    <div className="px-4 py-2 border-b border-border flex items-center gap-2 min-w-0 text-xs">
                        <span className="shrink-0 text-foreground-subtle">Ad name</span>
                        <span
                            title={row.generatedAdName || undefined}
                            className={`truncate flex-1 min-w-0 ${row.generatedAdName ? 'font-mono text-foreground' : 'italic text-amber-300'}`}
                        >
                            {row.generatedAdName || 'Not named yet'}
                        </span>
                        {row.generatedAdName && <CopyButton text={row.generatedAdName} />}
                    </div>

                    {/* Destination URL + CTA — top-of-card QC bar above copy options */}
                    <div className="px-4 py-2.5 border-b border-border bg-background-tertiary/40 flex flex-wrap items-center justify-between gap-3 text-xs">
                        <div className="flex items-center gap-2 min-w-0 flex-1">
                            <Link2 className="w-3.5 h-3.5 shrink-0 text-foreground-subtle" />
                            <span className="shrink-0 text-foreground-subtle uppercase tracking-wider font-semibold text-[10px]">URL</span>
                            {(() => {
                                const rawUrl = row.slots.destinationUrl?.trim();
                                const validUrl = safeHttpUrl(rawUrl);
                                if (validUrl) {
                                    return (
                                        <>
                                            <a
                                                href={validUrl}
                                                target="_blank"
                                                rel="noopener noreferrer"
                                                title={validUrl}
                                                className="text-sm text-accent-primary hover:underline truncate min-w-0"
                                            >
                                                {rawUrl}
                                            </a>
                                            <CopyButton text={validUrl} />
                                        </>
                                    );
                                }
                                if (rawUrl) {
                                    return (
                                        <span className="text-amber-300 font-medium truncate" title={rawUrl}>
                                            Invalid URL ({rawUrl})
                                        </span>
                                    );
                                }
                                return <span className="text-amber-300 italic font-medium">Missing destination URL</span>;
                            })()}
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                            <span className="text-foreground-subtle uppercase tracking-wider font-semibold text-[10px]">CTA</span>
                            <span className="px-2.5 py-0.5 rounded-full border border-cyan-500/40 bg-cyan-500/15 text-cyan-200 text-xs font-semibold">
                                {CTA_OPTIONS.find(c => c.id === (row.callToAction || 'LEARN_MORE'))?.label || 'Learn More'}
                            </span>
                        </div>
                    </div>

                    {/* Copy Section */}
                    <div className="p-5 space-y-4">
                        {/* Two column layout for copy */}
                        <div className="grid grid-cols-2 gap-4">
                            {/* Primary Texts */}
                            <div className={panel}>
                                <h4 className={`${panelHead} ${COPY_TYPE.primary_text.text}`}>
                                    Primary Text <span className="ml-auto text-foreground-subtle tabular-nums">{filledPrimaryTexts.length}</span>
                                </h4>
                                <div className="space-y-2 p-3">
                                    {filledPrimaryTexts.length > 0 ? (
                                        filledPrimaryTexts.map((slot, idx) => (
                                            <div
                                                key={idx}
                                                className={`p-2 rounded-lg bg-background-tertiary/50 border ${COPY_TYPE.primary_text.border}`}
                                            >
                                                <span className="text-xs text-foreground-muted font-medium">{idx + 1}.</span>
                                                <p className="text-sm text-foreground leading-relaxed mt-0.5 whitespace-pre-wrap">
                                                    {slot?.isCustomized ? slot.localText : slot?.masterItem.text}
                                                </p>
                                            </div>
                                        ))
                                    ) : (
                                        <p className="text-xs text-foreground-muted italic">No primary texts</p>
                                    )}
                                </div>
                            </div>

                            {/* Headlines */}
                            <div className={panel}>
                                <h4 className={`${panelHead} ${COPY_TYPE.headline.text}`}>
                                    Headlines <span className="ml-auto text-foreground-subtle tabular-nums">{filledHeadlineCount}</span>
                                </h4>
                                <div className="space-y-2 p-3">
                                    {displayHeadlines.length > 0 ? (
                                        displayHeadlines.map((slot, idx) => (
                                            <div
                                                key={idx}
                                                className={`p-2 rounded-lg bg-background-tertiary/50 border ${COPY_TYPE.headline.border}`}
                                            >
                                                <span className="text-xs text-foreground-muted font-medium">
                                                    {isCarouselRow ? `Card ${idx + 1}.` : `${idx + 1}.`}
                                                </span>
                                                {slot ? (
                                                    <p className="text-sm text-foreground font-medium mt-0.5">
                                                        {slot.isCustomized ? slot.localText : slot.masterItem.text}
                                                    </p>
                                                ) : (
                                                    <p className="text-sm text-foreground-muted italic mt-0.5">No headline</p>
                                                )}
                                            </div>
                                        ))
                                    ) : (
                                        <p className="text-xs text-foreground-muted italic">No headlines</p>
                                    )}
                                </div>
                            </div>
                        </div>

                    </div>
                </div>
            </div>
        </div>
    );
}
