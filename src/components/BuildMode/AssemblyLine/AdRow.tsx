'use client';

import React, { useState, useCallback, useMemo, useEffect, useRef } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { MoreVertical, Copy, Trash2, FileText, Link, AlertTriangle, X, MessageSquare, Send, Settings2, Sparkles, Type, Eraser } from 'lucide-react';
import { ReadyBadge } from '@/components/ReadyBadge';
import { rowIssues, type RowIssueField } from '@/lib/rowIssues';
import { AdRow as AdRowType, CopyItem, SlotItem, Asset, AdType, AdComment, GlobalPromptSettings, mergeAdTypes, normalizeHeadlineSlots, CTA_OPTIONS, CallToAction } from '@/types';
import { CAROUSEL_MIN_CARDS, isSingleAdType } from '@/types/ad-types';
import { AD_TYPE_COLORS } from '@/types';
import { DropSlot } from './DropSlot';
import { COPY_TYPE } from '@/components/copyType';
import { AssetPickerPopover } from '@/components/AssetPickerPopover';
import { MediaStacks } from '@/components/MediaStacks';
import { SingleSizes } from '@/components/SingleSizes';
import { useAuth } from '@/components/AuthContext';
import { CarouselPairingHint } from '@/components/CarouselPairingHint';
import { FocusCreative } from './FocusCreative';
import { AdNamingDrawer } from './AdNamingDrawer';
import { AdRowCompactAsset } from './AdRowCompactAsset';
import { buildStacks } from '@/lib/meta/multiMedia';

// Copy someone typed straight into an empty slot
function typedCopy(text: string, type: 'headline' | 'primary_text'): CopyItem {
    return { id: `manual-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, text, type, source: 'manual', createdAt: new Date() };
}

const filledCount = (slots: unknown[]) => slots.filter(Boolean).length;

/** How many slots a column shows: up to the last filled one plus `extra` empty, and at least `min`. */
function shownSlotCount(slots: unknown[], min: number, extra = 1): number {
    let last = -1;
    slots.forEach((s, i) => { if (s) last = i; });
    return Math.min(slots.length, Math.max(min, last + 1 + extra));
}

interface AdRowProps {
    row: AdRowType;
    rowIndex: number;  // 0-based index for display as row number
    onUpdate: (updates: Partial<AdRowType>) => void;
    onDelete: () => void;
    onDuplicate: () => void;
    onDuplicateStructure: () => void;
    onApplyToAllRows: (slotType: 'headline' | 'primary_text', slotIndex: number, item: SlotItem) => void;
    totalRows: number;  // To know if Apply to All should show
    // Drive assets (pre-loaded at campaign level)
    cachedDriveAssets: Asset[];
    // Used asset counts across all rows
    usedAssetCounts: Record<string, number>;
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
    // Copywriter: highlighted when it's writing for this row; the sparkle aims it here
    isCopyTarget?: boolean;
    onAimCopywriter?: () => void;
    /** Make this row the selected ad (on any click or focus inside it). */
    onSelect?: () => void;
    /** Focus view: one ad on screen, its creative shown large. */
    focus?: boolean;
}

export function AdRow({
    row,
    rowIndex,
    onUpdate,
    onDelete,
    onDuplicate,
    onDuplicateStructure,
    onApplyToAllRows,
    totalRows,
    cachedDriveAssets,
    usedAssetCounts,
    onAddToActive,
    userName,
    globalSettings,
    onRefreshAssets,
    hasFolderConfigured,
    isAssetsLoading,
    isCopyTarget,
    onAimCopywriter,
    onSelect,
    focus = false,
}: AdRowProps) {
    const { driveAccessToken } = useAuth();
    const [showMenu, setShowMenu] = useState(false);
    const [showAssetPicker, setShowAssetPicker] = useState(false);
    const [urlValue, setUrlValue] = useState(row.slots.destinationUrl || '');
    const [displayedAssetIndex, setDisplayedAssetIndex] = useState(0);

    // Re-sync URL input when row data changes (e.g., campaign switch or
    // Firestore rehydration) — state adjustment during render
    const [prevDestinationUrl, setPrevDestinationUrl] = useState(row.slots.destinationUrl || '');
    if ((row.slots.destinationUrl || '') !== prevDestinationUrl) {
        setPrevDestinationUrl(row.slots.destinationUrl || '');
        setUrlValue(row.slots.destinationUrl || '');
    }
    const [duplicateWarning, setDuplicateWarning] = useState<string | null>(null);
    const [showComments, setShowComments] = useState(false);
    const [newCommentText, setNewCommentText] = useState('');
    const [showNamingSettings, setShowNamingSettings] = useState(false);
    const [isEditingAngleName, setIsEditingAngleName] = useState(false);
    const [isPlayingVideo, setIsPlayingVideo] = useState(false);
    const [showCreativeNote, setShowCreativeNote] = useState(false);
    const creativeNoteOpen = showCreativeNote || !!row.creativeNote?.trim();
    const hasAnyCopy = row.slots.primaryTexts.some(Boolean) || row.slots.headlines.some(Boolean);
    const handleClearCopy = () => {
        onUpdate({
            slots: {
                ...row.slots,
                primaryTexts: row.slots.primaryTexts.map(() => null),
                headlines: row.slots.headlines.map(() => null),
            },
        });
        setShowMenu(false);
    };
    // The ad name saves itself from the naming template once the row has an
    // angle name and a type (or someone has opened the naming panel), so Review
    // and publish never see a row without one.
    const readyToName = !!row.generatedAdName || showNamingSettings || (!!row.angleName?.trim() && !!row.adType);

    // The ready check beside the ad name; each item jumps to its field
    const issues = useMemo(() => rowIssues(row), [row]);
    const rootRef = useRef<HTMLDivElement>(null);
    const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const menuRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        if (!showMenu) return;
        const onDown = (e: MouseEvent) => {
            if (menuRef.current && !menuRef.current.contains(e.target as Node)) setShowMenu(false);
        };
        const onKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape') setShowMenu(false);
        };
        document.addEventListener('mousedown', onDown);
        document.addEventListener('keydown', onKey);
        return () => {
            document.removeEventListener('mousedown', onDown);
            document.removeEventListener('keydown', onKey);
        };
    }, [showMenu]);

    useEffect(() => () => {
        if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    }, []);

    const jumpTo = (field: RowIssueField) => {
        if (field === 'name') {
            if (!row.angleName?.trim()) setIsEditingAngleName(true);
            else setShowNamingSettings(true);
            return;
        }
        const el = rootRef.current?.querySelector<HTMLElement>(`[data-issue="${field}"]`);
        if (!el) return;
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        // Prefer visible form inputs/selects/textareas; avoid hidden opacity-0 hover buttons
        const target = el.querySelector<HTMLElement>('select, textarea, input, button:not(.opacity-0)');
        target?.focus({ preventScroll: true });
        el.classList.remove('issue-flash');
        void el.offsetWidth;
        el.classList.add('issue-flash');
        if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
        flashTimerRef.current = setTimeout(() => el.classList.remove('issue-flash'), 1400);
    };

    // Compute generated ad name at component level for autosave
    const computedGeneratedName = useMemo(() => {
        const templates = globalSettings?.namingTemplates || [];
        const defaultTemplateId = globalSettings?.defaultNamingTemplateId;
        if (templates.length === 0) return '';

        // Prefer row-level template, fall back to global default
        const rowTemplateId = row.namingValues?.templateId;
        const activeTemplate = templates.find(t => t.id === rowTemplateId)
            || templates.find(t => t.id === defaultTemplateId)
            || templates[0];
        if (!activeTemplate) return '';

        const adTypesConfig = mergeAdTypes(globalSettings?.adTypes);

        const parts = activeTemplate.tokens.map(tok => {
            let val = '';
            if (tok.type === 'auto') {
                if (tok.autoSource === 'angleName') {
                    val = row.angleName || '';
                } else if (tok.autoSource === 'adType') {
                    const adTypeConfig = adTypesConfig.find(t => t.id === row.adType);
                    val = adTypeConfig?.namingAlias || row.adType || '';
                }
            } else {
                val = row.namingValues?.values?.[tok.key] || '';
            }
            return val.replace(/\s+/g, '-');
        }).filter(Boolean);

        return parts.length > 0 ? parts.join(activeTemplate.separator) : '';
    }, [globalSettings, row.angleName, row.adType, row.namingValues]);

    // Sync generated name to row data — relies on page-level debounce for Firestore persistence
    useEffect(() => {
        if (!readyToName) return;
        if (!computedGeneratedName || computedGeneratedName === row.generatedAdName) return;

        // Call onUpdate directly — the page-level 3s debounce handles coalescing
        onUpdate({ generatedAdName: computedGeneratedName });
    }, [computedGeneratedName, row.generatedAdName, onUpdate, readyToName]);

    // Comment helpers
    const comments = row.comments || [];
    const hasComments = comments.length > 0;
    const lastComment = hasComments ? comments[comments.length - 1] : null;
    const lastCommentFromReviewer = lastComment?.author === 'reviewer';
    const lastCommentFromBuilder = lastComment?.author === 'builder';

    const handleAddComment = () => {
        if (!newCommentText.trim()) return;
        const newComment: AdComment = {
            id: crypto.randomUUID(),
            text: newCommentText.trim(),
            author: 'builder',
            authorName: userName || 'Builder',
            createdAt: new Date(),
        };
        onUpdate({
            comments: [...comments, newComment],
            reviewStatus: 'pending'  // Reset to pending when builder responds
        });
        setNewCommentText('');
    };

    const handleClearComments = () => {
        onUpdate({ comments: [], reviewStatus: 'pending' });
        setShowComments(false);
    };

    // Show duplicate warning with auto-dismiss
    const showDuplicateWarning = useCallback((columnName: string) => {
        setDuplicateWarning(`This copy already exists in ${columnName}. Customize the existing one to free up the original.`);
        // Auto-dismiss after 4 seconds
        setTimeout(() => setDuplicateWarning(null), 4000);
    }, []);

    // Convert CopyItem to SlotItem when dropped
    const handleSlotDrop = useCallback((
        slotType: 'headline' | 'primary_text',
        slotIndex: number,
        item: CopyItem
    ) => {
        // Get the slots for this column type
        const slotsInColumn = slotType === 'headline' ? row.slots.headlines : row.slots.primaryTexts;

        // Check for duplicates in the same column (excluding the target slot and customized slots)
        const isDuplicate = slotsInColumn.some((slot, idx) => {
            // Skip the slot we're dropping into
            if (idx === slotIndex) return false;
            // Skip empty slots
            if (!slot) return false;
            // If the slot is customized, the original text isn't "taken" - allow re-use
            if (slot.isCustomized) return false;
            // Check if the master item text matches
            return slot.masterItem.text === item.text;
        });

        if (isDuplicate) {
            // Show warning - can't add duplicate in same column
            const columnName = slotType === 'headline' ? 'Headlines' : 'Primary Texts';
            showDuplicateWarning(columnName);
            return; // Prevent the drop
        }

        // Copywriter results and copy typed into a slot join the Active Palette
        // (deduped by text there), so other rows can reuse them
        if ((item.source === 'ai_generated' || item.source === 'manual') && onAddToActive) {
            onAddToActive(item);
        }

        // Auto-add historical items to Active Palette
        if (item.source === 'historical' && onAddToActive) {
            // Create a new item for the Active Palette
            const activeItem: CopyItem = {
                ...item,
                id: `${item.id}-active-${Date.now()}`,
                source: 'historical',
            };
            onAddToActive(activeItem);
        }

        const slotItem: SlotItem = {
            masterItem: item,
            isCustomized: false,
        };

        const updatedSlots = { ...row.slots };

        if (slotType === 'headline') {
            const newHeadlines = [...updatedSlots.headlines];
            newHeadlines[slotIndex] = slotItem;
            updatedSlots.headlines = newHeadlines;
        } else {
            const newPrimaryTexts = [...updatedSlots.primaryTexts];
            newPrimaryTexts[slotIndex] = slotItem;
            updatedSlots.primaryTexts = newPrimaryTexts;
        }

        onUpdate({ slots: updatedSlots });
    }, [row.slots, onAddToActive, onUpdate, showDuplicateWarning]);

    const handleSlotClear = (slotType: 'headline' | 'primary_text', slotIndex: number) => {
        const updatedSlots = { ...row.slots };

        if (slotType === 'headline') {
            const newHeadlines = [...updatedSlots.headlines];
            newHeadlines[slotIndex] = null;
            updatedSlots.headlines = newHeadlines;
        } else {
            const newPrimaryTexts = [...updatedSlots.primaryTexts];
            newPrimaryTexts[slotIndex] = null;
            updatedSlots.primaryTexts = newPrimaryTexts;
        }

        onUpdate({ slots: updatedSlots });
    };

    const handleLocalEdit = (
        slotType: 'headline' | 'primary_text',
        slotIndex: number,
        newText: string
    ) => {
        const updatedSlots = { ...row.slots };
        const slots = slotType === 'headline' ? updatedSlots.headlines : updatedSlots.primaryTexts;
        const currentSlot = slots[slotIndex];

        if (currentSlot) {
            const isCustomized = newText !== currentSlot.masterItem.text;
            const updatedSlot: SlotItem = {
                ...currentSlot,
                localText: isCustomized ? newText : undefined,
                isCustomized,
            };

            if (slotType === 'headline') {
                const newHeadlines = [...updatedSlots.headlines];
                newHeadlines[slotIndex] = updatedSlot;
                updatedSlots.headlines = newHeadlines;
            } else {
                const newPrimaryTexts = [...updatedSlots.primaryTexts];
                newPrimaryTexts[slotIndex] = updatedSlot;
                updatedSlots.primaryTexts = newPrimaryTexts;
            }

            onUpdate({ slots: updatedSlots });
        }
    };

    const handleApplyToAll = (slotType: 'headline' | 'primary_text', slotIndex: number) => {
        const slots = slotType === 'headline' ? row.slots.headlines : row.slots.primaryTexts;
        const item = slots[slotIndex];
        if (item) {
            onApplyToAllRows(slotType, slotIndex, item);
        }
    };

    const handleUrlChange = () => {
        onUpdate({
            slots: { ...row.slots, destinationUrl: urlValue || null },
        });
    };

    const handleSelectAssets = (assets: Asset[]) => {
        onUpdate({
            assets,
            slots: {
                ...row.slots,
                headlines: normalizeHeadlineSlots(row.slots.headlines, row.adType, assets.length),
            },
        });
        setDisplayedAssetIndex(0); // Reset to first asset
    };

    // Resolve ad type config by merging standardized metadata with user settings
    const adTypesConfig = useMemo(
        () => mergeAdTypes(globalSettings?.adTypes),
        [globalSettings?.adTypes]
    );

    // A row with no type yet takes as many assets as any type allows
    const currentTypeConfig = adTypesConfig.find(t => t.id === row.adType);
    const maxAssets = currentTypeConfig?.maxAssets ?? Math.max(...adTypesConfig.map(t => t.maxAssets));
    const showStacks = row.adType === 'multi_media' && row.assets.length > 0;
    const stackCount = useMemo(() => (showStacks ? buildStacks(row.assets).length : 0), [showStacks, row.assets]);

    // Changing type keeps every asset, so switching back loses nothing; a row
    // over its new type's limit says what publishes (Sizes for single ads)
    const handleTypeChange = (newType: AdType) => {
        onUpdate({
            adType: newType,
            slots: {
                ...row.slots,
                headlines: normalizeHeadlineSlots(row.slots.headlines, newType, row.assets.length),
            },
        });
    };
    // Single ads carry up to 3 sizes; show where each goes once there's more than one
    const showSizes = isSingleAdType(row.adType) && row.assets.length > 1;
    // Focus shows each size large with its placement, so it skips the small Sizes panel
    const showSizesPanel = showSizes && !focus;
    const clearAssets = () => {
        onUpdate({ assets: [], slots: { ...row.slots, headlines: normalizeHeadlineSlots(row.slots.headlines, row.adType, 0) } });
        setDisplayedAssetIndex(0);
        setIsPlayingVideo(false);
    };

    const showApplyToAll = totalRows > 1;

    // Focus: Primary text and Headlines each sit in a panel with a header band
    const sectionPanel = 'space-y-2 pb-3 px-3 rounded-xl border border-border bg-background/50 overflow-hidden';
    const sectionHead = '-mx-3 mb-3 px-3 py-2 border-b border-border bg-background-tertiary';

    // Ad type: under the thumbnail, or in the side column in Focus
    const typePicker = (
        <div data-issue="type" className={focus ? "w-full rounded-lg" : "w-full mt-3 rounded-lg"}>
            <span className="text-[10px] font-medium text-foreground-subtle uppercase tracking-wide mb-1 block">
                Ad Type
            </span>
            {(() => {
                const currentType = adTypesConfig.find(t => t.id === row.adType);

                // Styles per color id, in AD_TYPE_COLORS order - bg + border combos
                const colorStyles = [
                    { bg: 'bg-blue-500/20', border: 'border-blue-500/50', text: 'text-blue-300' },
                    { bg: 'bg-emerald-500/20', border: 'border-emerald-500/50', text: 'text-emerald-300' },
                    { bg: 'bg-purple-500/20', border: 'border-purple-500/50', text: 'text-purple-300' },
                    { bg: 'bg-pink-500/20', border: 'border-pink-500/50', text: 'text-pink-300' },
                    { bg: 'bg-amber-500/20', border: 'border-amber-500/50', text: 'text-amber-300' },
                    { bg: 'bg-cyan-500/20', border: 'border-cyan-500/50', text: 'text-cyan-300' },
                    { bg: 'bg-rose-500/20', border: 'border-rose-500/50', text: 'text-rose-300' },
                    { bg: 'bg-indigo-500/20', border: 'border-indigo-500/50', text: 'text-indigo-300' },
                ];

                const colorIndex = AD_TYPE_COLORS.findIndex(c => c.id === currentType?.color);
                const style = currentType
                    ? colorStyles[Math.max(colorIndex, 0)]
                    : { bg: 'bg-rose-500/10', border: 'border-rose-500/40', text: 'text-rose-300' };

                return (
                    <div className="space-y-2">
                        <select
                            value={row.adType || ''}
                            onChange={(e) => handleTypeChange(e.target.value as AdType)}
                            className={`w-full px-3 py-2 text-xs font-medium rounded-full ${style.bg} border ${style.border} ${style.text} focus:outline-none cursor-pointer appearance-none transition-all hover:opacity-90`}
                            style={{
                                backgroundImage: `url("data:image/svg+xml,%3csvg xmlns='http://www.w3.org/2000/svg' fill='none' viewBox='0 0 20 20'%3e%3cpath stroke='%23ffffff80' stroke-linecap='round' stroke-linejoin='round' stroke-width='1.5' d='M6 8l4 4 4-4'/%3e%3c/svg%3e")`,
                                backgroundPosition: 'right 0.5rem center',
                                backgroundRepeat: 'no-repeat',
                                backgroundSize: '1rem 1rem',
                                paddingRight: '2rem',
                            }}
                        >
                            {!row.adType && (
                                <option value="" disabled>Select Type...</option>
                            )}
                            {adTypesConfig.map((type) => (
                                <option key={type.id} value={type.id}>
                                    {type.displayName}
                                </option>
                            ))}
                        </select>

                        {/* Asset counter/limit indicator */}
                        <div className="flex flex-col gap-0.5 px-1">
                            <div className="flex items-center justify-between">
                                <span className="text-[9px] text-foreground-subtle uppercase tracking-wider flex items-center gap-1">
                                    Assets
                                    {row.adType === 'carousel' && <CarouselPairingHint />}
                                </span>
                                <span className={`text-[9px] font-bold ${row.assets.length >= maxAssets ? 'text-accent-primary' : 'text-foreground-muted'}`}>
                                    {row.assets.length} / {maxAssets}
                                </span>
                            </div>
                            {row.adType === 'carousel' && row.assets.length < CAROUSEL_MIN_CARDS && (
                                <span className="text-[10px] leading-tight text-amber-400">
                                    Needs at least {CAROUSEL_MIN_CARDS} cards to publish
                                </span>
                            )}
                            {/* Multi-media rows show this hint beside their stacks instead */}
                            {currentTypeConfig?.recommendedUse && !showStacks && !showSizesPanel && (
                                <span className="text-[10px] leading-tight text-foreground-subtle/80 italic">
                                    {currentTypeConfig.recommendedUse}
                                </span>
                            )}
                        </div>
                    </div>
                );
            })()}
        </div>
    );

    return (
        <div
            ref={rootRef}
            id={`ad-row-${row.id}`}
            onPointerDownCapture={onSelect}
            onFocusCapture={onSelect}
            className={`@container bg-background-secondary border rounded-xl p-4 transition-colors relative ${focus
                ? 'border-border'
                : isCopyTarget
                ? 'border-purple-500/50 ring-1 ring-purple-500/30'
                : 'border-border hover:border-border-hover'}`}
        >
            {/* Duplicate Warning Banner */}
            <AnimatePresence>
                {duplicateWarning && (
                    <motion.div
                        initial={{ opacity: 0, y: -10, height: 0 }}
                        animate={{ opacity: 1, y: 0, height: 'auto' }}
                        exit={{ opacity: 0, y: -10, height: 0 }}
                        className="mb-3 p-3 rounded-lg bg-amber-500/10 border border-amber-500/30 flex items-start gap-3"
                    >
                        <AlertTriangle className="w-5 h-5 text-amber-500 flex-shrink-0 mt-0.5" />
                        <div className="flex-1">
                            <p className="text-sm font-medium text-amber-200">Duplicate Copy Blocked</p>
                            <p className="text-xs text-amber-300/80 mt-0.5">{duplicateWarning}</p>
                        </div>
                        <button
                            onClick={() => setDuplicateWarning(null)}
                            className="p-1 rounded hover:bg-amber-500/20 text-amber-400"
                        >
                            <X className="w-4 h-4" />
                        </button>
                    </motion.div>
                )}
            </AnimatePresence>

            {/* Header Row: [Row #] [Angle Name] [Settings] ─────── [Comments] */}
            <div className="flex items-center gap-2 mb-4">
                {/* Row number badge */}
                <span className="w-7 h-7 flex items-center justify-center rounded-md bg-foreground-subtle/10 text-foreground-subtle text-xs font-bold">
                    {String(rowIndex + 1).padStart(2, '0')}
                </span>

                {/* Left zone: Angle Name + Settings (naming/identity) */}
                {/* Click-to-edit Angle Name */}
                {isEditingAngleName ? (
                    <input
                        type="text"
                        value={row.angleName || ''}
                        onChange={(e) => onUpdate({ angleName: e.target.value })}
                        onBlur={() => setIsEditingAngleName(false)}
                        onKeyDown={(e) => e.key === 'Enter' && setIsEditingAngleName(false)}
                        placeholder="Angle Name..."
                        autoFocus
                        className="px-2 py-1 text-base font-semibold rounded bg-background border border-accent-primary focus:outline-none text-foreground"
                    />
                ) : (
                    <span
                        onClick={() => setIsEditingAngleName(true)}
                        className="px-2 py-1 text-base font-semibold rounded cursor-text hover:bg-background-tertiary transition-colors text-foreground"
                        title="Click to edit"
                    >
                        {row.angleName || <span className="text-foreground-subtle/60 italic">Angle Name...</span>}
                    </span>
                )}

                {/* Settings button - right next to angle name */}
                <div className="relative">
                    <button
                        onClick={() => setShowNamingSettings(!showNamingSettings)}
                        className={`p-1.5 rounded-lg border transition-colors ${showNamingSettings
                            ? 'bg-accent-primary/20 border-accent-primary text-accent-primary'
                            : 'bg-background-tertiary border-border text-foreground-muted hover:text-foreground hover:border-border-hover'
                            }`}
                        title={row.generatedAdName
                            ? `Ad name: ${row.generatedAdName}`
                            : 'No ad name yet: add an angle name and a type.'}
                    >
                        <Settings2 className="w-4 h-4" />
                    </button>
                    {/* Pulsing warning dot if ad name is missing */}
                    {!row.generatedAdName && (
                        <span className="absolute -top-1 -right-1 w-2.5 h-2.5 rounded-full bg-amber-400" />
                    )}
                </div>

                {/* Copywriter: open it in the Palette, aimed at this row */}
                {onAimCopywriter && (
                    <button
                        onClick={onAimCopywriter}
                        className={`p-1.5 rounded-lg border transition-colors ${isCopyTarget
                            ? 'bg-purple-500/15 border-purple-500/50 text-purple-300'
                            : 'bg-background-tertiary border-border text-foreground-muted hover:text-purple-300 hover:border-purple-500/40'}`}
                        title="Write copy for this ad"
                        aria-label="Write copy for this ad"
                    >
                        <Sparkles className="w-4 h-4" />
                    </button>
                )}

                {/* Published badge - prominent blue tag */}
                {row.lastPublishedAt && (
                    <span
                        className="flex items-center gap-1 px-2 py-0.5 rounded-full bg-blue-500/20 border border-blue-500/50 text-blue-400 text-xs font-medium"
                        title={`Sent to Meta on ${new Date(row.lastPublishedAt).toLocaleDateString()}`}
                    >
                        <Send className="w-3 h-3" />
                        Published
                    </span>
                )}

                {/* Spacer */}
                <div className="flex-1" />

                <ReadyBadge issues={issues} onJump={jumpTo} size={focus ? 'md' : 'sm'} />

                {/* Right zone: Comments (collaboration) */}
                {!showComments && (
                    <button
                        onClick={() => setShowComments(true)}
                        className={`p-2 rounded-lg border transition-colors flex items-center gap-1.5 ${lastCommentFromReviewer
                            ? 'bg-amber-500/20 border-amber-500/50 text-amber-400 animate-pulse'
                            : lastCommentFromBuilder
                                ? 'bg-purple-500/20 border-purple-500/50 text-purple-400'
                                : hasComments
                                    ? 'bg-accent-primary/20 border-accent-primary/50 text-accent-primary'
                                    : 'bg-background-tertiary border-border text-foreground-muted hover:text-foreground hover:border-border-hover'
                            }`}
                        title={hasComments ? `${comments.length} comment(s)` : 'Add comment'}
                    >
                        <MessageSquare className="w-5 h-5" />
                        {hasComments && <span className="text-sm font-medium">{comments.length}</span>}
                    </button>
                )}
            </div>

            {/* Focus: the full ad name the naming template builds, so nobody has to hover for it */}
            {focus && (
                <p className="-mt-3 mb-3 pl-11 flex items-baseline gap-2 min-w-0 text-xs text-foreground-subtle">
                    <span className="shrink-0">Ad name</span>
                    {row.generatedAdName
                        ? <span className="font-mono text-foreground-muted truncate">{row.generatedAdName}</span>
                        : <span className="italic truncate">Builds itself once the ad has an angle name and a type</span>}
                </p>
            )}

            {/* Optional 1-line creative note for the Copywriter (collapsed until toggled or filled) */}
            <div className="mb-3">
                {creativeNoteOpen ? (
                    <div className="flex items-center gap-1.5">
                        <Sparkles className="w-3.5 h-3.5 text-purple-400/70 shrink-0" />
                        <input
                            type="text"
                            autoFocus={showCreativeNote && !row.creativeNote?.trim()}
                            value={row.creativeNote || ''}
                            onChange={(e) => onUpdate({ creativeNote: e.target.value.slice(0, 500) })}
                            onBlur={() => { if (!row.creativeNote?.trim()) setShowCreativeNote(false); }}
                            onKeyDown={(e) => { if (e.key === 'Escape' && !row.creativeNote?.trim()) setShowCreativeNote(false); }}
                            placeholder="Tell AI what's happening in the visual so hooks match it (e.g. UGC creator unboxes product in the rain, shows close-up at 0:04)…"
                            aria-label="Creative note for AI copywriter"
                            className="flex-1 min-w-0 h-7 px-2.5 rounded-md bg-background/70 border border-border/60 text-xs text-foreground placeholder:text-foreground-subtle/70 focus:outline-none focus:border-purple-400/60"
                        />
                        <button
                            type="button"
                            onClick={() => { onUpdate({ creativeNote: '' }); setShowCreativeNote(false); }}
                            title="Clear and hide creative note"
                            aria-label="Clear creative note"
                            className="p-1 rounded text-foreground-subtle hover:text-foreground hover:bg-background-tertiary transition-colors"
                        >
                            <X className="w-3 h-3" />
                        </button>
                    </div>
                ) : (
                    <button
                        type="button"
                        onClick={() => setShowCreativeNote(true)}
                        title="Describe what's happening in this image or video so the Copywriter writes visual-aware hooks"
                        className="inline-flex items-center gap-1.5 text-[11px] text-foreground-subtle hover:text-purple-300 transition-colors"
                    >
                        <Sparkles className="w-3 h-3 text-purple-400/70" />
                        <span>+ Add creative note for AI</span>
                    </button>
                )}
            </div>

            {/* Comment Thread Panel (Expandable) - now below header */}
            <AnimatePresence>
                {showComments && (
                    <motion.div
                        initial={{ opacity: 0, height: 0 }}
                        animate={{ opacity: 1, height: 'auto' }}
                        exit={{ opacity: 0, height: 0 }}
                        className="mb-4 p-3 rounded-lg bg-background-tertiary border border-border"
                    >
                        <div className="flex items-center justify-between mb-2">
                            <span className="text-xs font-medium text-foreground">Comments ({comments.length})</span>
                            <div className="flex items-center gap-2">
                                {hasComments && (
                                    <button
                                        onClick={handleClearComments}
                                        className="text-[10px] text-foreground-muted hover:text-foreground"
                                    >
                                        Clear All
                                    </button>
                                )}
                                <button
                                    onClick={() => setShowComments(false)}
                                    className="p-1 rounded hover:bg-background text-foreground-muted"
                                >
                                    <X className="w-3 h-3" />
                                </button>
                            </div>
                        </div>

                        {/* Comment Thread */}
                        <div className="space-y-2 max-h-32 overflow-y-auto mb-2">
                            {comments.length === 0 ? (
                                <p className="text-xs text-foreground-muted italic">No comments yet</p>
                            ) : (
                                comments.map((comment) => (
                                    <div
                                        key={comment.id}
                                        className={`p-2 rounded text-xs ${comment.author === 'builder'
                                            ? 'bg-accent-primary/10 border border-accent-primary/30'
                                            : 'bg-amber-500/10 border border-amber-500/30'
                                            }`}
                                    >
                                        <div className="flex items-center gap-1 mb-0.5">
                                            <span className={`font-medium ${comment.author === 'builder' ? 'text-accent-primary' : 'text-amber-500'
                                                }`}>
                                                {comment.authorName || (comment.author === 'builder' ? 'Builder' : 'Reviewer')}
                                            </span>
                                            <span className="text-foreground-subtle text-[10px]">
                                                {new Date(comment.createdAt).toLocaleDateString()}
                                            </span>
                                        </div>
                                        <p className="text-foreground">{comment.text}</p>
                                    </div>
                                ))
                            )}
                        </div>

                        {/* Add Comment Input */}
                        <div className="flex gap-2">
                            <input
                                type="text"
                                value={newCommentText}
                                onChange={(e) => setNewCommentText(e.target.value)}
                                onKeyDown={(e) => e.key === 'Enter' && handleAddComment()}
                                placeholder="Add a note for reviewer..."
                                className="flex-1 px-3 py-1.5 text-sm rounded-lg bg-background border border-border focus:border-accent-primary focus:outline-none"
                            />
                            <button
                                onClick={handleAddComment}
                                disabled={!newCommentText.trim()}
                                className="px-3 py-1.5 rounded-lg bg-accent-primary text-white disabled:opacity-50 hover:bg-accent-primary-hover transition-colors"
                            >
                                <Send className="w-4 h-4" />
                            </button>
                        </div>
                    </motion.div>
                )}
            </AnimatePresence>

            {/* Naming Settings Panel */}
            <AdNamingDrawer
                isOpen={showNamingSettings}
                onClose={() => setShowNamingSettings(false)}
                row={row}
                globalSettings={globalSettings}
                adTypesConfig={adTypesConfig}
                computedGeneratedName={computedGeneratedName}
                onUpdate={onUpdate}
            />

            {/* Narrow rows (split-screen Palette): the URL column moves under the copy */}
            <div className={focus ? 'grid grid-cols-[auto_minmax(0,1fr)] gap-5 items-start' : 'flex flex-wrap @3xl:flex-nowrap gap-4'}>
                {/* Visual Anchor (Thumbnail; Focus shows every asset large) */}
                <div data-issue="assets" className={focus ? 'relative w-[200px] rounded-lg' : 'w-32 flex-shrink-0 relative rounded-lg'}>
                    {focus ? (
                        <FocusCreative
                            assets={row.assets}
                            adType={row.adType}
                            activeIndex={displayedAssetIndex}
                            onSelectIndex={(i) => { setDisplayedAssetIndex(i); setIsPlayingVideo(false); }}
                            onEdit={() => setShowAssetPicker(true)}
                            onClear={clearAssets}
                        />
                    ) : (
                        <AdRowCompactAsset
                            assets={row.assets}
                            displayedAssetIndex={displayedAssetIndex}
                            isPlayingVideo={isPlayingVideo}
                            driveAccessToken={driveAccessToken}
                            onSelectIndex={(i) => { setDisplayedAssetIndex(i); setIsPlayingVideo(false); }}
                            onSetPlayingVideo={setIsPlayingVideo}
                            onEdit={() => setShowAssetPicker(true)}
                            onClear={clearAssets}
                        />
                    )}

                    {/* Asset Picker Popover */}
                    <AssetPickerPopover
                        isOpen={showAssetPicker}
                        onClose={() => setShowAssetPicker(false)}
                        onSelectAssets={handleSelectAssets}
                        currentAssets={row.assets}
                        cachedAssets={cachedDriveAssets}
                        usedAssetCounts={usedAssetCounts}
                        maxSelection={maxAssets}
                        onRefreshAssets={onRefreshAssets}
                        hasFolderConfigured={hasFolderConfigured}
                        isLoading={isAssetsLoading}
                    />

                    {!focus && typePicker}
                </div>

                {/* Copy Slots (+ multi-media stacks underneath, in the space the tall asset card leaves) */}
                <div className={focus ? 'col-span-2 row-start-2 min-w-0 flex flex-col gap-4' : 'flex-1 min-w-0 flex flex-col gap-4'}>
                <div className={focus ? 'flex flex-col gap-5' : 'grid grid-cols-2 gap-4'}>
                    {/* Primary Text Slots */}
                    <div data-issue="primary" className={focus ? sectionPanel : 'space-y-2 rounded-lg'}>
                        <div className={`flex items-center gap-2 ${focus ? sectionHead : 'mb-2'} ${COPY_TYPE.primary_text.text}`}>
                            <FileText className="w-3 h-3" />
                            <span className="text-xs font-medium uppercase tracking-wide">
                                Primary Text
                            </span>
                            {row.adType !== 'carousel' && (
                                <span className="ml-auto text-[10px] text-foreground-subtle" title="Filled primary text slots">
                                    {filledCount(row.slots.primaryTexts)} of {row.slots.primaryTexts.length}
                                </span>
                            )}
                        </div>
                        {/* Carousels publish a single message above all cards — show one
                            slot; slots 2–5 keep their data for a switch back to other types.
                            Otherwise: the filled slots plus one empty one, so empty rows stay short. */}
                        {row.slots.primaryTexts.slice(0, row.adType === 'carousel' ? 1 : shownSlotCount(row.slots.primaryTexts, 1)).map((item, index) => (
                            <DropSlot
                                key={`pt-${index}`}
                                slotType="primary_text"
                                slotIndex={index}
                                item={item}
                                onDrop={(droppedItem) => handleSlotDrop('primary_text', index, droppedItem)}
                                onClear={() => handleSlotClear('primary_text', index)}
                                onLocalEdit={(newText) => handleLocalEdit('primary_text', index, newText)}
                                onTypeNew={(text) => handleSlotDrop('primary_text', index, typedCopy(text, 'primary_text'))}
                                onApplyToAll={() => handleApplyToAll('primary_text', index)}
                                showApplyToAll={showApplyToAll && item !== null}
                                placeholder={row.adType === 'carousel' ? 'Primary Text — shown above all cards' : `Primary Text ${index + 1}`}
                            />
                        ))}
                        {row.adType === 'carousel' && (
                            <p className="text-[10px] leading-tight text-foreground-subtle/80 italic px-1">
                                One primary text, shown above every card.
                            </p>
                        )}
                    </div>

                    {/* Headline Slots */}
                    <div data-issue="headline" className={focus ? sectionPanel : 'space-y-2 rounded-lg'}>
                        <div className={`flex items-center gap-2 ${focus ? sectionHead : 'mb-2'} ${COPY_TYPE.headline.text}`}>
                            <Type className="w-3 h-3" />
                            <span className="text-xs font-medium uppercase tracking-wide">
                                Headlines
                            </span>
                            {row.adType !== 'carousel' && (
                                <span className="ml-auto text-[10px] text-foreground-subtle" title="Filled headline slots">
                                    {filledCount(row.slots.headlines)} of {row.slots.headlines.length}
                                </span>
                            )}
                        </div>
                        {/* Carousels: one headline per card (Card N = Headline N). Otherwise the
                            filled slots plus one empty one. */}
                        {row.slots.headlines.slice(0, row.adType === 'carousel'
                            ? shownSlotCount(row.slots.headlines, Math.max(2, Math.min(row.assets.length, row.slots.headlines.length)), 0)
                            : shownSlotCount(row.slots.headlines, 1)).map((item, index) => (
                            <DropSlot
                                key={`h-${index}`}
                                slotType="headline"
                                slotIndex={index}
                                item={item}
                                onDrop={(droppedItem) => handleSlotDrop('headline', index, droppedItem)}
                                onClear={() => handleSlotClear('headline', index)}
                                onLocalEdit={(newText) => handleLocalEdit('headline', index, newText)}
                                onTypeNew={(text) => handleSlotDrop('headline', index, typedCopy(text, 'headline'))}
                                onApplyToAll={() => handleApplyToAll('headline', index)}
                                showApplyToAll={showApplyToAll && item !== null}
                                placeholder={row.adType === 'carousel' ? `Card ${index + 1} headline` : `Headline ${index + 1}`}
                            />
                        ))}
                    </div>
                </div>

                {/* Multi-media: auto-stacked orientation variants, as they'll publish */}
                {showStacks && (
                    <div className="rounded-xl border border-border bg-background-tertiary/60 px-3 py-2.5">
                        <div className="flex items-baseline justify-between gap-3 mb-2">
                            <span className="text-xs font-medium text-foreground-subtle uppercase tracking-wide">
                                Media Stacks · {stackCount} {stackCount === 1 ? 'stack' : 'stacks'}
                            </span>
                            <span className="text-[10px] text-foreground-subtle/80 italic truncate">
                                {currentTypeConfig?.recommendedUse}
                            </span>
                        </div>
                        <MediaStacks
                            assets={row.assets}
                            size="lg"
                            selectedIndex={displayedAssetIndex}
                            onSelect={(i) => { setDisplayedAssetIndex(i); setIsPlayingVideo(false); }}
                        />
                    </div>
                )}

                {/* Single ads: each size and the placements it goes to, as they'll publish */}
                {showSizesPanel && (
                    <div className="rounded-xl border border-border bg-background-tertiary/60 px-3 py-2.5">
                        <div className="flex items-baseline justify-between gap-3 mb-2">
                            <span className="text-xs font-medium text-foreground-subtle uppercase tracking-wide">
                                Sizes
                            </span>
                            <span className="text-[10px] text-foreground-subtle/80 italic truncate">
                                {currentTypeConfig?.recommendedUse}
                            </span>
                        </div>
                        <SingleSizes
                            assets={row.assets}
                            size="lg"
                            selectedIndex={displayedAssetIndex}
                            onSelect={(i) => { setDisplayedAssetIndex(i); setIsPlayingVideo(false); }}
                        />
                    </div>
                )}
                </div>

                {/* URL Input + Actions */}
                <div className={focus ? 'col-start-2 row-start-1 min-w-0 flex flex-col gap-3' : 'w-full flex items-end gap-3 @3xl:w-56 @3xl:flex-col @3xl:items-stretch @3xl:justify-between @3xl:gap-0'}>
                    {focus && typePicker}
                    {/* URL Input */}
                    <div data-issue="url" className={`rounded-lg ${focus ? '' : 'flex-1 min-w-0 @3xl:flex-none'}`}>
                        <div className="flex items-center gap-2 mb-2">
                            <Link className="w-3 h-3 text-foreground-subtle" />
                            <span className="text-xs font-medium text-foreground-subtle uppercase tracking-wide">
                                Destination URL
                            </span>
                        </div>
                        <input
                            type="url"
                            value={urlValue}
                            onChange={(e) => setUrlValue(e.target.value)}
                            onBlur={handleUrlChange}
                            placeholder="https://..."
                            className="w-full px-3 py-2 text-sm bg-background-tertiary border border-border rounded-lg focus:outline-none focus:border-accent-primary transition-colors"
                        />
                    </div>

                    {/* CTA Selector */}
                    <div className={focus ? '' : 'w-44 shrink-0 @3xl:w-auto @3xl:mt-3'}>
                        <span className="text-[10px] font-medium text-foreground-subtle uppercase tracking-wide mb-1 block">
                            Call to Action
                        </span>
                        <select
                            value={row.callToAction || 'LEARN_MORE'}
                            onChange={(e) => onUpdate({ callToAction: e.target.value as CallToAction })}
                            className="w-full px-3 py-2 text-xs font-medium rounded-lg bg-background-tertiary border border-border text-foreground focus:outline-none focus:border-accent-primary cursor-pointer transition-colors"
                        >
                            {CTA_OPTIONS.map((cta) => (
                                <option key={cta.id} value={cta.id}>
                                    {cta.label}
                                </option>
                            ))}
                        </select>
                    </div>

                    {/* Row Actions */}
                    <div ref={menuRef} className="relative">
                        <button
                            onClick={() => setShowMenu(!showMenu)}
                            aria-label="Row actions"
                            aria-expanded={showMenu}
                            className="p-2 rounded-lg hover:bg-background-tertiary transition-colors"
                        >
                            <MoreVertical className="w-4 h-4 text-foreground-muted" />
                        </button>

                        {showMenu && (
                            <motion.div
                                initial={{ opacity: 0, scale: 0.95 }}
                                animate={{ opacity: 1, scale: 1 }}
                                className="absolute bottom-full right-0 mb-2 w-48 bg-background-tertiary border border-border rounded-lg shadow-lg overflow-hidden z-10"
                            >
                                <button
                                    onClick={() => { onDuplicate(); setShowMenu(false); }}
                                    className="w-full flex items-center gap-2 px-3 py-2 text-sm hover:bg-background transition-colors"
                                >
                                    <Copy className="w-4 h-4" />
                                    Duplicate Row
                                </button>
                                <button
                                    onClick={() => { onDuplicateStructure(); setShowMenu(false); }}
                                    className="w-full flex items-center gap-2 px-3 py-2 text-sm hover:bg-background transition-colors"
                                >
                                    <FileText className="w-4 h-4" />
                                    Duplicate Structure
                                </button>
                                <button
                                    onClick={handleClearCopy}
                                    disabled={!hasAnyCopy}
                                    title="Clear all headlines and primary texts on this ad (keeps assets, URL, CTA, and name)"
                                    className="w-full flex items-center gap-2 px-3 py-2 text-sm hover:bg-background transition-colors disabled:opacity-40 disabled:pointer-events-none"
                                >
                                    <Eraser className="w-4 h-4" />
                                    Clear Copy
                                </button>
                                <button
                                    onClick={() => { onDelete(); setShowMenu(false); }}
                                    className="w-full flex items-center gap-2 px-3 py-2 text-sm text-accent-error hover:bg-accent-error/10 transition-colors"
                                >
                                    <Trash2 className="w-4 h-4" />
                                    Delete Row
                                </button>
                            </motion.div>
                        )}
                    </div>
                </div>
            </div>
        </div>
    );
}
