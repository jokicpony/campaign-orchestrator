'use client';

import React from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { Plus, Layers, ChevronLeft, ChevronRight } from 'lucide-react';
import { rowLabel } from '@/lib/ai/rowContext';
import { rowIssues } from '@/lib/rowIssues';
import { AdRow as AdRowType, SlotItem, Asset, CopyItem, GlobalPromptSettings } from '@/types';
import { AdRow } from './AdRow';

interface AssemblyLineProps {
    rows: AdRowType[];
    onUpdateRow: (rowId: string, updates: Partial<AdRowType>) => void;
    onDeleteRow: (rowId: string) => void;
    onDuplicateRow: (rowId: string) => void;
    onDuplicateStructure: (rowId: string) => void;
    onAddRow: () => void;
    onApplyToAllRows: (slotType: 'headline' | 'primary_text', slotIndex: number, item: SlotItem) => void;
    // Drive assets (loaded at campaign level)
    cachedDriveAssets: Asset[];
    // Auto-add to Active Palette when dropping from historical
    onAddToActive?: (item: CopyItem) => void;
    // Current user's display name for comments
    userName?: string;
    // Global settings for naming conventions
    globalSettings?: GlobalPromptSettings;
    // Callback to trigger asset reload (e.g., after Drive reconnect)
    onRefreshAssets?: () => void;
    // Whether a Drive folder has been configured
    hasFolderConfigured?: boolean;
    // Whether assets are currently loading
    isAssetsLoading?: boolean;
    // Copywriter (in the Palette): which row it writes for, and how a row aims it
    copyTargetRowId?: string | null;
    onAimCopywriter?: (rowId: string) => void;
    /** Working in a row (a click or focus inside it) makes it the selected ad. */
    onSelectRow?: (rowId: string) => void;
    /** The campaign's Context: a button beside New ad and the panel it opens under the header. */
    contextButton?: React.ReactNode;
    contextPanel?: React.ReactNode;
    /** Focus: one ad at a time (the selected ad). All: every row. */
    view?: AssemblyView;
    onViewChange?: (view: AssemblyView) => void;
}

export type AssemblyView = 'focus' | 'all';

const VIEWS: { id: AssemblyView; label: string }[] = [
    { id: 'focus', label: 'Focus' },
    { id: 'all', label: 'All ads' },
];

export function AssemblyLine({
    rows,
    onUpdateRow,
    onDeleteRow,
    onDuplicateRow,
    onDuplicateStructure,
    onAddRow,
    onApplyToAllRows,
    cachedDriveAssets,
    onAddToActive,
    userName,
    globalSettings,
    onRefreshAssets,
    hasFolderConfigured,
    isAssetsLoading,
    copyTargetRowId,
    onAimCopywriter,
    onSelectRow,
    contextButton,
    contextPanel,
    view = 'all',
    onViewChange,
}: AssemblyLineProps) {
    const focus = view === 'focus' && rows.length > 0;
    const focusIndex = Math.max(0, rows.findIndex(r => r.id === copyTargetRowId));
    const focusRow = focus ? rows[focusIndex] : null;
    const issueCounts = React.useMemo(() => rows.map(r => rowIssues(r).length), [rows]);
    const goTo = (index: number) => {
        const row = rows[index];
        if (row) onSelectRow?.(row.id);
    };


    // Compute how many times each asset is used across all rows
    const usedAssetCounts = React.useMemo(() => {
        const counts: Record<string, number> = {};
        rows.forEach(row => {
            row.assets.forEach(asset => {
                counts[asset.id] = (counts[asset.id] || 0) + 1;
            });
        });
        return counts;
    }, [rows]);

    return (
        <div className={`flex flex-col overflow-hidden relative ${focus ? 'flex-1 min-h-0' : 'h-full'}`}>
            {/* Header - fixed at top: view switch, the ad stepper, Context, New ad, each its own group */}
            <div className="@container/al flex-shrink-0 h-14 flex flex-col justify-center px-4 bg-background-secondary border-b border-border-hover">
                <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-3 min-w-0 flex-1">
                        {onViewChange ? (
                            <div className="shrink-0 flex p-0.5 rounded-lg bg-background border border-border-hover" role="tablist" aria-label="Assembly view">
                                {VIEWS.map(v => (
                                    <button
                                        key={v.id}
                                        role="tab"
                                        aria-selected={view === v.id}
                                        onClick={() => onViewChange(v.id)}
                                        className={`px-3 py-1.5 rounded-md text-sm font-medium transition-colors ${view === v.id
                                            ? 'bg-foreground text-background shadow-sm'
                                            : 'text-foreground-muted hover:text-foreground hover:bg-background-tertiary'}`}
                                    >
                                        {v.label}
                                    </button>
                                ))}
                            </div>
                        ) : (
                            <h2 className="text-lg font-semibold text-foreground">Assembly Line</h2>
                        )}
                        {focus ? (
                            <div className="flex items-stretch h-9 min-w-0 flex-1 max-w-[26rem] rounded-lg border border-border-hover bg-background-tertiary overflow-hidden">
                                <button
                                    onClick={() => goTo(focusIndex - 1)}
                                    disabled={focusIndex === 0}
                                    className="shrink-0 flex items-center gap-1 pl-2 pr-2.5 border-r border-border-hover bg-surface-tertiary text-xs font-medium text-foreground hover:bg-background-secondary disabled:text-foreground-subtle/50 disabled:pointer-events-none transition-colors"
                                    title="Previous ad"
                                >
                                    <ChevronLeft className="w-4 h-4" />
                                    <span className="hidden @2xl/al:inline">Back</span>
                                </button>
                                <span
                                    className={`shrink-0 self-center ml-2.5 w-2 h-2 rounded-full ${issueCounts[focusIndex] ? 'bg-amber-400' : 'bg-emerald-400'}`}
                                    title={issueCounts[focusIndex] ? `${issueCounts[focusIndex]} to fix` : 'Ready to publish'}
                                />
                                <select
                                    value={focusRow?.id ?? ''}
                                    onChange={e => onSelectRow?.(e.target.value)}
                                    aria-label="Ad in focus"
                                    className="min-w-0 flex-1 px-2 bg-transparent text-xs font-medium text-foreground focus:outline-none cursor-pointer"
                                >
                                    {rows.map((r, i) => (
                                        <option key={r.id} value={r.id}>
                                            {rowLabel(r, i)}{issueCounts[i] ? ` · ${issueCounts[i]} to fix` : ''}
                                        </option>
                                    ))}
                                </select>
                                <span className="hidden @2xl/al:flex items-center pr-2 text-[11px] text-foreground-subtle tabular-nums whitespace-nowrap">{focusIndex + 1} of {rows.length}</span>
                                <button
                                    onClick={() => goTo(focusIndex + 1)}
                                    disabled={focusIndex >= rows.length - 1}
                                    className="shrink-0 flex items-center gap-1 pl-2.5 pr-2 border-l border-border-hover bg-surface-tertiary text-xs font-medium text-foreground hover:bg-background-secondary disabled:text-foreground-subtle/50 disabled:pointer-events-none transition-colors"
                                    title="Next ad"
                                >
                                    Next
                                    <ChevronRight className="w-4 h-4" />
                                </button>
                            </div>
                        ) : (
                            <span className="ml-2 text-[11px] text-foreground-subtle tabular-nums">{rows.length} ad{rows.length !== 1 ? 's' : ''}</span>
                        )}
                    </div>
                    <div className="shrink-0 flex items-center gap-2">
                        {cachedDriveAssets.length > 0 && (
                            <span className="hidden @4xl/al:inline whitespace-nowrap text-xs text-foreground-muted bg-accent-drive/10 text-accent-drive px-2 py-1 rounded-full">
                                {cachedDriveAssets.length} assets loaded
                            </span>
                        )}
                        {contextButton}
                        <button
                            onClick={onAddRow}
                            className="h-9 flex items-center gap-2 px-3 rounded-lg bg-blue-500 hover:bg-blue-600 transition-colors text-sm font-semibold text-white"
                        >
                            <Plus className="w-4 h-4" />
                            New ad
                        </button>
                    </div>
                </div>
            </div>

            {contextPanel}

            {/* Scrollable Content Area */}
            <div className={`flex-1 min-h-0 overflow-y-auto ${focus ? 'p-4' : 'p-6'}`}>
                {rows.length === 0 ? (
                    <motion.div
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        className="flex flex-col items-center justify-center py-16 border-2 border-dashed border-border rounded-xl"
                    >
                        <Layers className="w-12 h-12 text-foreground-subtle mb-4" />
                        <p className="text-foreground-muted text-lg mb-6">No ads yet</p>
                        <button
                            onClick={onAddRow}
                            className="flex items-center gap-2 px-4 py-2 rounded-lg bg-accent-primary hover:bg-accent-primary-hover transition-colors font-medium"
                        >
                            <Plus className="w-4 h-4" />
                            New ad
                        </button>
                    </motion.div>
                ) : focusRow ? (
                    <AnimatePresence mode="wait" initial={false}>
                        <motion.div
                            key={focusRow.id}
                            initial={{ opacity: 0, x: 12 }}
                            animate={{ opacity: 1, x: 0 }}
                            exit={{ opacity: 0, x: -12 }}
                            transition={{ duration: 0.15 }}
                        >
                            <AdRow
                                row={focusRow}
                                rowIndex={focusIndex}
                                onUpdate={(updates) => onUpdateRow(focusRow.id, updates)}
                                onDelete={() => onDeleteRow(focusRow.id)}
                                onDuplicate={() => onDuplicateRow(focusRow.id)}
                                onDuplicateStructure={() => onDuplicateStructure(focusRow.id)}
                                onApplyToAllRows={onApplyToAllRows}
                                totalRows={rows.length}
                                cachedDriveAssets={cachedDriveAssets}
                                usedAssetCounts={usedAssetCounts}
                                onAddToActive={onAddToActive}
                                userName={userName}
                                globalSettings={globalSettings}
                                onRefreshAssets={onRefreshAssets}
                                hasFolderConfigured={hasFolderConfigured}
                                isAssetsLoading={isAssetsLoading}
                                isCopyTarget
                                focus
                            />
                        </motion.div>
                    </AnimatePresence>
                ) : (
                    <div className="space-y-4">
                        {rows.map((row, index) => (
                            <motion.div
                                key={row.id}
                                initial={{ opacity: 0, y: 20 }}
                                animate={{ opacity: 1, y: 0 }}
                                transition={{ delay: index * 0.05 }}
                            >
                                <AdRow
                                    row={row}
                                    rowIndex={index}
                                    onUpdate={(updates) => onUpdateRow(row.id, updates)}
                                    onDelete={() => onDeleteRow(row.id)}
                                    onDuplicate={() => onDuplicateRow(row.id)}
                                    onDuplicateStructure={() => onDuplicateStructure(row.id)}
                                    onApplyToAllRows={onApplyToAllRows}
                                    totalRows={rows.length}
                                    cachedDriveAssets={cachedDriveAssets}
                                    usedAssetCounts={usedAssetCounts}
                                    onAddToActive={onAddToActive}
                                    userName={userName}
                                    globalSettings={globalSettings}
                                    onRefreshAssets={onRefreshAssets}
                                    hasFolderConfigured={hasFolderConfigured}
                                    isAssetsLoading={isAssetsLoading}
                                    isCopyTarget={row.id === copyTargetRowId}
                                    onAimCopywriter={onAimCopywriter ? () => onAimCopywriter(row.id) : undefined}
                                    onSelect={onSelectRow ? () => onSelectRow(row.id) : undefined}
                                />
                            </motion.div>
                        ))}
                    </div>
                )}
            </div>
        </div>
    );
}
