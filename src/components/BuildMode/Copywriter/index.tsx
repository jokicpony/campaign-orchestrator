'use client';

import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
    BookOpen, Check, ChevronDown, ChevronRight, Code2, Layers, Link2, Loader2,
    Plus, Settings2, Sparkles, Square, Wand2, X,
} from 'lucide-react';
import type { AdRow, AdType, AdTypeConfig, CampaignBrief, CopyItem, GlobalPromptSettings } from '@/types';
import type { CopyContextPage, CopyTurn, CopyWinner } from '@/types/copywriter';
import { Draggable } from '@/lib/dnd';
import { fetchContextPages, writeCopy, type CopyUsage } from '@/lib/ai/copywriter';
import {
    buildMessages, buildSystemPrompt, combineDirection, COPY_FOLLOW_UPS,
    countPhrase, fillCountsForMode, fillInstruction, FILL_ANGLES, historyWindow,
    KILL_LIST_MAX, KILL_TERM_MAX, longFormInstruction, SETTINGS_TEXT_MAX,
    type CopyOutputMode,
} from '@/lib/ai/prompts';
import { normalizePageUrl, rowContextFor, rowLabel, teamPicks } from '@/lib/ai/rowContext';
import { UseButton, UseNote, useUseNote, type CopyTarget, type UseCopyResult } from '../CopyTarget';
import { CampaignContextPanel, notesFor, upsertPages, type OtherCampaign } from '../CampaignContext';
import { COPY_TYPE } from '@/components/copyType';
import { copyModelKey } from '@/lib/ai/gemini';

interface CopywriterPanelProps {
    /** The conversation is kept per campaign for the session (see `sessions`). */
    campaignId: string;
    rows: AdRow[];
    targetRowId: string | null;
    brief: CampaignBrief;
    /** Functional update so async page reads never overwrite newer edits. */
    onBriefChange: (update: (brief: CampaignBrief) => CampaignBrief) => void;
    otherCampaigns: OtherCampaign[];
    globalSettings: GlobalPromptSettings;
    /** The selected ad (picked at the top of the Palette): Use adds a result to it. */
    target: CopyTarget;
    /** Jump to an ad row (used by batch progress items). */
    onTargetRow?: (rowId: string) => void;
    /** Open Settings directly on the Copywriter tab. */
    onOpenSettings?: () => void;
    /** The Palette's Top Performers, best first: shared context for every row. */
    topCopy: CopyWinner[];
    /** Fill an ad: put up to `counts` of the results in the row's empty slots, in order. */
    onFill?: (rowId: string, items: CopyItem[], counts: { headlines: number; primaryTexts: number }) => UseCopyResult;
    /** The team's ad types, offered when the ad has none yet (Fill needs one). */
    adTypes: AdTypeConfig[];
    onSetAdType: (rowId: string, type: AdType) => void;
    /** Synchronous read of latest rows so sequential Fill All sees copy just placed in prior ads. */
    getLatestRows?: () => AdRow[];
}

export interface CopywriterHandle {
    /** A row's sparkle button: focus the box. */
    open: () => void;
    /** "Riff on this" from a Palette card: pin it and write variations for the target row. */
    riff: (item: CopyItem) => void;
}

export function riffInstruction(item: Pick<CopyItem, 'text' | 'type'>): string {
    const kind = item.type === 'headline' ? 'headline' : 'primary text';
    return `Write fresh variations of this ${kind}: "${item.text}". Keep what makes it work; change the hook and the wording.`;
}

type ResultItem = CopyItem;

interface Entry {
    id: string;
    rowId: string;
    rowLabel: string;
    instruction: string;
    angleLabel?: string;
    status: 'reading' | 'writing' | 'done' | 'error';
    raw: string;
    items: ResultItem[];
    error?: string;
    /** Auto-fill: how many of each it asked for, then what landed in the row. */
    fill?: { headlines: number; primaryTexts: number };
    filled?: UseCopyResult;
    usage?: CopyUsage;
    prompt?: { system: string; messages: { role: string; content: string }[] };
    used?: UsedContext;
}

interface UsedContext {
    brand: boolean;
    notes: boolean;
    links: number;
    linksNotRead: number;
    landing: 'read' | 'failed' | 'none';
    landingError?: string;
    topCopy: number;
}

interface BatchItem {
    rowId: string;
    label: string;
    status: 'queued' | 'writing' | 'done' | 'error' | 'stopped';
    detail?: string;
}

interface AngleChip {
    id: string;
    label: string;
    hint: string;
    text: string;
    custom?: boolean;
}

const OUTPUT_MODES: { id: CopyOutputMode; label: string }[] = [
    { id: 'both', label: 'Fill empty' },
    { id: 'primary_text', label: 'Primary text' },
    { id: 'headline', label: 'Headlines' },
    { id: 'story', label: 'Story' },
];

// A landing page that failed to read is retried after this long, not on every write.
const RETRY_FAILED_PAGE_MS = 10 * 60 * 1000;
// A landing page read successfully is read again after this long, so a changed
// price or offer reaches the copywriter (Context links have Read again).
const REFRESH_PAGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Each campaign's workbench history, kept in memory for the browser session.
 */
const sessions = new Map<string, { entries: Entry[]; turns: CopyTurn[] }>();

function restoredEntries(campaignId: string): Entry[] {
    return (sessions.get(campaignId)?.entries ?? []).map(e =>
        e.status === 'reading' || e.status === 'writing' ? { ...e, status: 'error' as const, error: 'Stopped.' } : e
    );
}

export const CopywriterPanel = forwardRef<CopywriterHandle, CopywriterPanelProps>(function CopywriterPanel({
    campaignId,
    rows,
    targetRowId,
    brief,
    onBriefChange,
    otherCampaigns,
    globalSettings,
    target,
    onTargetRow,
    onOpenSettings,
    topCopy,
    onFill,
    adTypes,
    onSetAdType,
    getLatestRows,
}, ref) {
    const [contextOpen, setContextOpen] = useState(false);
    const [outputMode, setOutputMode] = useState<CopyOutputMode>('both');
    const [autoPlace, setAutoPlace] = useState(true);
    const [selectedAngleId, setSelectedAngleId] = useState<string | null>(null);
    const [tweak, setTweak] = useState('');
    const [riffItem, setRiffItem] = useState<CopyItem | null>(null);
    const [historyOpen, setHistoryOpen] = useState(false);

    const [cleared, setCleared] = useState<{ entries: Entry[]; turns: CopyTurn[] } | null>(null);
    const [entries, setEntries] = useState<Entry[]>(() => restoredEntries(campaignId));
    const [turns, setTurns] = useState<CopyTurn[]>(() => sessions.get(campaignId)?.turns ?? []);
    useEffect(() => {
        sessions.set(campaignId, { entries: entries.slice(-20), turns });
    }, [campaignId, entries, turns]);
    const [showPromptFor, setShowPromptFor] = useState<string | null>(null);

    const [batchItems, setBatchItems] = useState<BatchItem[] | null>(null);
    const [batchRunning, setBatchRunning] = useState(false);
    const batchAbortRef = useRef(false);

    const abortRef = useRef<AbortController | null>(null);
    const busyRef = useRef(false);
    const inputRef = useRef<HTMLTextAreaElement>(null);
    const rowsRef = useRef(rows);
    const pagesRef = useRef(brief.contextPages ?? []);
    const turnsRef = useRef(turns);
    const getLatestRowsRef = useRef(getLatestRows);
    useLayoutEffect(() => { getLatestRowsRef.current = getLatestRows; }, [getLatestRows]);
    useLayoutEffect(() => { rowsRef.current = rows; }, [rows]);
    useLayoutEffect(() => { pagesRef.current = brief.contextPages ?? []; }, [brief.contextPages]);
    useLayoutEffect(() => { turnsRef.current = turns; }, [turns]);

    const targetIndex = rows.findIndex(r => r.id === targetRowId);
    const targetRow = targetIndex >= 0 ? rows[targetIndex] : null;
    const links = useMemo(() => brief.contextLinks ?? [], [brief.contextLinks]);
    const pages = useMemo(() => brief.contextPages ?? [], [brief.contextPages]);
    const busy = batchRunning || entries.some(e => e.status === 'reading' || e.status === 'writing');
    const notes = notesFor(brief);

    const readyLinks = useMemo(
        () => links.filter(l => pages.find(p => normalizePageUrl(p.url) === normalizePageUrl(l))?.text).length,
        [links, pages],
    );
    const hasBrandVoice = !!globalSettings.brandVoice?.trim();
    const hasPersonas = !!globalSettings.targetPersonas?.trim();
    const killCount = (globalSettings.killList ?? []).filter(w => w.trim()).length;

    const adSlots = targetRow ? [...targetRow.slots.headlines, ...targetRow.slots.primaryTexts] : [];
    const hasTopCopy = topCopy.length > 0 || adSlots.some(s => s?.masterItem.source === 'historical');
    const hasAdCopy = adSlots.some(Boolean);
    const followUps = COPY_FOLLOW_UPS.filter(s => hasTopCopy || !s.needsTopCopy);

    // Combinable Angle Chips: built-in angles + custom team presets from Settings
    const angleChips = useMemo<AngleChip[]>(() => {
        const builtIn: AngleChip[] = FILL_ANGLES
            .filter(a => (hasTopCopy || !a.needsTopCopy) && (hasAdCopy || !a.needsAdCopy))
            .map(a => ({ id: `builtin:${a.label}`, label: a.label, hint: a.hint, text: a.text }));
        const custom: AngleChip[] = (globalSettings.copyPresets ?? [])
            .filter(p => p.label.trim() && p.text.trim())
            .map(p => ({ id: `custom:${p.id}`, label: p.label, hint: p.hint || p.text, text: p.text, custom: true }));
        return [...custom, ...builtIn];
    }, [hasTopCopy, hasAdCopy, globalSettings.copyPresets]);

    const activeAngle = angleChips.find(c => c.id === selectedAngleId) ?? null;

    const effectiveMode: Exclude<CopyOutputMode, 'story'> = outputMode === 'story' ? 'both' : outputMode;
    const modeFillCounts = useMemo(
        () => (targetRow ? fillCountsForMode(targetRow, effectiveMode) : { headlines: 0, primaryTexts: 0 }),
        [targetRow, effectiveMode],
    );
    const needsType = !!targetRow && !targetRow.adType;
    const canFillTarget = !needsType && (modeFillCounts.headlines + modeFillCounts.primaryTexts) > 0;
    const adNumber = targetIndex >= 0 ? String(targetIndex + 1).padStart(2, '0') : '';

    // Rows eligible for "Fill all empty ads" in the current output mode
    const fillableRows = useMemo(() => {
        if (outputMode === 'story') return [];
        return rows
            .map((r, i) => ({ row: r, index: i, counts: fillCountsForMode(r, outputMode) }))
            .filter(x => !!x.row.adType && (x.counts.headlines + x.counts.primaryTexts) > 0);
    }, [rows, outputMode]);
    const untypedRowCount = useMemo(() => rows.filter(r => !r.adType).length, [rows]);

    useEffect(() => () => {
        batchAbortRef.current = true;
        abortRef.current?.abort();
    }, []);

    const patchEntry = useCallback((id: string, patch: Partial<Entry>) => {
        setEntries(prev => prev.map(e => (e.id === id ? { ...e, ...patch } : e)));
    }, []);

    // ─── Core single-row generation (used by both single run and Fill All batch) ──

    const runForRow = useCallback(async (opts: {
        row: AdRow;
        rowIndex: number;
        instructionText: string;
        angleLabel?: string;
        mode: 'fill' | 'story' | 'write';
        fill?: { headlines: number; primaryTexts: number };
        knownPagesOverride?: CopyContextPage[];
    }): Promise<{ ok: boolean; detail?: string; pages: CopyContextPage[]; aborted?: boolean }> => {
        const { row: targetR, rowIndex: idx, instructionText, angleLabel, mode, fill } = opts;
        const controller = new AbortController();
        abortRef.current = controller;

        const rawAsk = mode === 'fill' && fill
            ? fillInstruction(fill, instructionText)
            : mode === 'story'
                ? longFormInstruction(instructionText)
                : instructionText.trim() || 'Write strong options for this ad.';
        const ask = rawAsk.slice(0, 6000);
        const entryId = `w-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const label = rowLabel(targetR, idx);

        setEntries(prev => [...prev, {
            id: entryId,
            rowId: targetR.id,
            rowLabel: label,
            instruction: ask,
            angleLabel,
            status: 'writing',
            raw: '',
            items: [],
            fill: mode === 'fill' ? fill : undefined,
        }]);
        setCleared(null);

        // Read the row's destination page once per campaign; every row shares it.
        let knownPages = opts.knownPagesOverride ?? pagesRef.current;
        const url = targetR.slots.destinationUrl?.trim();
        const isLink = !!url && /^https?:\/\//i.test(url);
        const known = url ? knownPages.find(p => normalizePageUrl(p.url) === normalizePageUrl(url)) : undefined;
        const age = known ? Date.now() - Date.parse(known.fetchedAt) : 0;
        const retry = !!known && (!Number.isFinite(age) || (known.error ? age > RETRY_FAILED_PAGE_MS : age > REFRESH_PAGE_MS));
        if (url && isLink && (!known || retry)) {
            patchEntry(entryId, { status: 'reading' });
            try {
                const fresh = await fetchContextPages([url], controller.signal);
                if (!controller.signal.aborted) {
                    knownPages = upsertPages(knownPages, fresh, links);
                    pagesRef.current = knownPages;
                    onBriefChange(b => ({ ...b, contextPages: upsertPages(b.contextPages ?? [], fresh, b.contextLinks ?? []) }));
                }
            } catch { /* write without it */ }
            if (controller.signal.aborted) {
                patchEntry(entryId, { status: 'error', error: 'Stopped.' });
                if (abortRef.current === controller) abortRef.current = null;
                return { ok: false, detail: 'Stopped', pages: knownPages, aborted: true };
            }
            patchEntry(entryId, { status: 'writing' });
        }

        const linkPages = links
            .map(l => knownPages.find(p => normalizePageUrl(p.url) === normalizePageUrl(l)))
            .filter((p): p is CopyContextPage => !!p && !!p.text);
        // Use latest synchronous rows so sequential Fill All sees copy placed into earlier ads as teamPicks
        const latestRows = getLatestRowsRef.current ? getLatestRowsRef.current() : rowsRef.current;
        const freshIndex = latestRows.findIndex(r => r.id === targetR.id);
        const freshRow = freshIndex >= 0 ? latestRows[freshIndex] : targetR;
        const rowCtx = {
            ...rowContextFor(freshRow, freshIndex >= 0 ? freshIndex : idx, knownPages),
            teamPicks: teamPicks(latestRows, freshIndex >= 0 ? freshIndex : idx, topCopy),
        };
        const landingPage = url ? knownPages.find(p => normalizePageUrl(p.url) === normalizePageUrl(url)) : undefined;
        const used: UsedContext = {
            brand: !!(globalSettings.brandVoice?.trim() || globalSettings.targetPersonas?.trim()),
            notes: !!notes.trim(),
            links: linkPages.length,
            linksNotRead: links.length - linkPages.length,
            landing: rowCtx.destinationPage ? 'read' : url ? 'failed' : 'none',
            landingError: rowCtx.destinationPage || !url ? undefined
                : !isLink ? 'the destination URL needs to start with https://'
                : landingPage?.error || 'it could not be read',
            topCopy: topCopy.length,
        };
        const currentTurns = turnsRef.current;
        const input = {
            brandVoice: (globalSettings.brandVoice ?? '').slice(0, SETTINGS_TEXT_MAX),
            targetPersonas: (globalSettings.targetPersonas ?? '').slice(0, SETTINGS_TEXT_MAX),
            killList: (globalSettings.killList ?? []).slice(0, KILL_LIST_MAX).map(w => w.slice(0, KILL_TERM_MAX)),
            campaign: { notes, pages: linkPages, topCopy },
            turns: currentTurns,
            row: rowCtx,
            instruction: ask,
            kind: mode,
            model: copyModelKey(globalSettings.copyModel),
        };
        const prompt = {
            system: buildSystemPrompt(input.brandVoice, input.targetPersonas, input.killList),
            messages: buildMessages(input.campaign, input.turns, input.row, input.instruction),
        };
        patchEntry(entryId, { prompt, used });

        try {
            const untagged = mode === 'story' ? 'primary_text' as const : undefined;
            const result = await writeCopy(input, raw => patchEntry(entryId, { raw }), controller.signal, untagged);
            if (controller.signal.aborted) {
                patchEntry(entryId, { status: 'error', error: 'Stopped.' });
                return { ok: false, detail: 'Stopped', pages: knownPages, aborted: true };
            }
            const now = Date.now();
            const items: ResultItem[] = result.items.map((item, i) => ({
                id: `ai-${now}-${i}`,
                text: item.text,
                type: item.type,
                source: 'ai_generated',
                createdAt: new Date(),
            }));
            const filled = mode === 'fill' && fill && onFill && items.length > 0
                ? onFill(targetR.id, items, fill)
                : undefined;
            const emptyReason = items.length > 0
                ? undefined
                : result.finishReason === 'content-filter'
                    ? 'Gemini filtered this response. Try rephrasing the prompt.'
                    : result.droppedByKillList > 0
                        ? `All ${result.droppedByKillList} option${result.droppedByKillList === 1 ? '' : 's'} contained kill-listed words. Try rephrasing.`
                        : 'Nothing usable came back. Try rephrasing.';
            patchEntry(entryId, {
                status: items.length === 0 ? 'error' : 'done',
                items,
                filled,
                usage: result.usage,
                error: emptyReason,
            });
            if (items.length > 0) {
                const assistantContent = (result.droppedByKillList > 0
                    ? items.map(item => `${item.type === 'headline' ? '[H]' : '[P]'} ${item.text}`).join('\n---\n')
                    : result.raw
                ).slice(0, 30000);
                const nextTurns = historyWindow([
                    ...turnsRef.current,
                    { role: 'user' as const, content: `AD: ${label}\nINSTRUCTION: ${ask}`.slice(0, 30000) },
                    { role: 'assistant' as const, content: assistantContent },
                ]);
                turnsRef.current = nextTurns;
                setTurns(nextTurns);
            }
            return {
                ok: items.length > 0 && (!filled || filled.ok),
                detail: filled ? filled.message : items.length > 0 ? `${items.length} options` : emptyReason,
                pages: knownPages,
            };
        } catch (err) {
            const aborted = controller.signal.aborted;
            const message = aborted ? 'Stopped.' : err instanceof Error ? err.message : 'The copywriter failed';
            patchEntry(entryId, { status: 'error', error: message });
            return { ok: false, detail: message, pages: knownPages, aborted };
        } finally {
            if (abortRef.current === controller) abortRef.current = null;
        }
    }, [links, notes, topCopy, globalSettings, onBriefChange, patchEntry, onFill]);

    // ─── User actions ───────────────────────────────────────────

    const buildCurrentDirection = useCallback((overrideTweak?: string) => {
        const parts: string[] = [];
        if (riffItem) parts.push(riffInstruction(riffItem));
        const combined = combineDirection(activeAngle?.text ?? '', overrideTweak ?? tweak);
        if (combined) parts.push(combined);
        return parts.join(' ');
    }, [riffItem, activeAngle, tweak]);

    const runSingle = useCallback(async (opts?: { forceWrite?: boolean; customDirection?: string; clearInput?: boolean }) => {
        if (!targetRow || busyRef.current) return;

        if (outputMode === 'story' && !opts?.forceWrite) {
            const storyText = (opts?.customDirection ?? tweak).trim();
            if (!storyText) {
                inputRef.current?.focus();
                return;
            }
            busyRef.current = true;
            try {
                await runForRow({
                    row: targetRow,
                    rowIndex: targetIndex,
                    instructionText: storyText,
                    angleLabel: 'Long-form story',
                    mode: 'story',
                });
            } finally {
                busyRef.current = false;
            }
            return;
        }

        const direction = opts?.customDirection ?? buildCurrentDirection();
        const shouldFill = !opts?.forceWrite && autoPlace && canFillTarget && outputMode !== 'story';

        // If the user explicitly asked for only headlines or primary text without filling, tell the model
        let finalDirection = direction;
        if (!shouldFill && outputMode === 'headline') {
            finalDirection = combineDirection('Write 5 strong headlines only (no primary text).', direction);
        } else if (!shouldFill && outputMode === 'primary_text') {
            finalDirection = combineDirection('Write 5 strong primary texts only (no headlines).', direction);
        }

        busyRef.current = true;
        if (opts?.clearInput) setTweak('');
        try {
            await runForRow({
                row: targetRow,
                rowIndex: targetIndex,
                instructionText: finalDirection,
                angleLabel: activeAngle?.label,
                mode: shouldFill ? 'fill' : 'write',
                fill: shouldFill ? modeFillCounts : undefined,
            });
        } finally {
            busyRef.current = false;
        }
    }, [targetRow, targetIndex, outputMode, tweak, buildCurrentDirection, autoPlace, canFillTarget, activeAngle, modeFillCounts, runForRow]);

    const runFillAll = useCallback(async () => {
        if (busyRef.current || fillableRows.length === 0 || outputMode === 'story') return;
        busyRef.current = true;
        batchAbortRef.current = false;
        setBatchRunning(true);

        const queue = fillableRows.map(x => ({
            rowId: x.row.id,
            index: x.index,
            label: rowLabel(x.row, x.index),
        }));
        setBatchItems(queue.map(q => ({ rowId: q.rowId, label: q.label, status: 'queued' })));

        const direction = buildCurrentDirection();
        let sharedPages = pagesRef.current;

        try {
            for (const item of queue) {
                if (batchAbortRef.current) {
                    setBatchItems(prev => prev?.map(b => b.status === 'queued' ? { ...b, status: 'stopped' } : b) ?? null);
                    break;
                }
                const freshRows = getLatestRowsRef.current ? getLatestRowsRef.current() : rowsRef.current;
                const freshIdx = freshRows.findIndex(r => r.id === item.rowId);
                if (freshIdx === -1) continue;
                const freshRow = freshRows[freshIdx];
                const counts = fillCountsForMode(freshRow, outputMode);
                if (counts.headlines + counts.primaryTexts === 0) {
                    setBatchItems(prev => prev?.map(b => b.rowId === item.rowId ? { ...b, status: 'done', detail: 'Already filled' } : b) ?? null);
                    continue;
                }

                setBatchItems(prev => prev?.map(b => b.rowId === item.rowId ? { ...b, status: 'writing' } : b) ?? null);
                const res = await runForRow({
                    row: freshRow,
                    rowIndex: freshIdx,
                    instructionText: direction,
                    angleLabel: activeAngle?.label,
                    mode: 'fill',
                    fill: counts,
                    knownPagesOverride: sharedPages,
                });
                sharedPages = res.pages;

                if (res.aborted || batchAbortRef.current) {
                    setBatchItems(prev => prev?.map(b =>
                        b.rowId === item.rowId
                            ? { ...b, status: 'stopped', detail: 'Stopped' }
                            : b.status === 'queued'
                                ? { ...b, status: 'stopped' }
                                : b
                    ) ?? null);
                    break;
                }

                setBatchItems(prev => prev?.map(b =>
                    b.rowId === item.rowId
                        ? { ...b, status: res.ok ? 'done' : 'error', detail: res.detail }
                        : b
                ) ?? null);
            }
        } finally {
            setBatchRunning(false);
            busyRef.current = false;
        }
    }, [fillableRows, outputMode, buildCurrentDirection, activeAngle, runForRow]);

    const stopAll = useCallback(() => {
        batchAbortRef.current = true;
        abortRef.current?.abort();
    }, []);

    useImperativeHandle(ref, () => ({
        open: () => { requestAnimationFrame(() => inputRef.current?.focus()); },
        riff: (item: CopyItem) => {
            setRiffItem(item);
            if (!targetRow || busyRef.current) return;
            void runSingle({ forceWrite: true, customDirection: riffInstruction(item) });
        },
    }), [targetRow, runSingle]);

    const clearConversation = () => {
        stopAll();
        setCleared({ entries, turns });
        setEntries([]);
        setTurns([]);
        setBatchItems(null);
        setHistoryOpen(false);
    };

    const undoClear = () => {
        if (!cleared) return;
        setEntries(cleared.entries);
        setTurns(cleared.turns);
        setCleared(null);
    };

    useEffect(() => {
        if (!cleared) return;
        const t = setTimeout(() => setCleared(null), 8000);
        return () => clearTimeout(t);
    }, [cleared]);

    // Workbench view: latest entry upfront, older entries tucked inside collapsible History
    const latestEntry = entries.length > 0 ? entries[entries.length - 1] : null;
    const earlierEntries = entries.length > 1 ? entries.slice(0, -1).reverse() : [];
    const showFollowUps = !!latestEntry && latestEntry.status === 'done' && !busy;

    const primaryCtaLabel = useMemo(() => {
        if (outputMode === 'story') return `Write story for ${adNumber || 'ad'}`;
        if (autoPlace && canFillTarget) {
            return `Fill ${adNumber} (${countPhrase(modeFillCounts)})`;
        }
        if (outputMode === 'headline') return `Generate headlines`;
        if (outputMode === 'primary_text') return `Generate primary text`;
        return `Generate options`;
    }, [outputMode, autoPlace, canFillTarget, adNumber, modeFillCounts]);

    // ─── Render ─────────────────────────────────────────────────

    return (
        <div className="@container flex-1 min-h-0 flex flex-col">
            {/* Live Context Ribbon: Campaign Context + Settings at a glance */}
            <div className="shrink-0 px-3 py-2 border-b border-border bg-background-secondary/80">
                <div className="flex items-center justify-between flex-wrap gap-1.5 text-[11px]">
                    <button
                        onClick={() => setContextOpen(o => !o)}
                        aria-expanded={contextOpen}
                        title="Add product links and campaign notes that the copywriter reads for every ad"
                        className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border font-medium transition-colors ${contextOpen
                            ? 'border-purple-300 bg-purple-500/30 text-white'
                            : 'border-purple-400/50 bg-purple-500/15 text-purple-100 hover:bg-purple-500/25'}`}
                    >
                        <Link2 className="w-3.5 h-3.5 shrink-0 text-purple-300" />
                        <span>
                            {links.length === 0 && !notes.trim() ? (
                                'Add campaign context'
                            ) : (
                                <>
                                    Campaign context
                                    {links.length > 0 ? ` · ${readyLinks}/${links.length} link${links.length === 1 ? '' : 's'}` : ''}
                                    {notes.trim() ? ' · Notes ✓' : ''}
                                </>
                            )}
                        </span>
                        {links.length > readyLinks && (
                            <span className="w-1.5 h-1.5 rounded-full bg-amber-400" title="A link isn't read yet" />
                        )}
                        <ChevronDown className={`w-3.5 h-3.5 transition-transform ${contextOpen ? 'rotate-180' : ''}`} />
                    </button>

                    <div className="flex items-center flex-wrap gap-1.5">
                        {topCopy.length > 0 && (
                            <span
                                className="inline-flex items-center px-2 py-0.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                                title="Imported Meta top performers are sent as context for every write"
                            >
                                {topCopy.length} winners
                            </span>
                        )}

                        <button
                            onClick={onOpenSettings}
                            disabled={!onOpenSettings}
                            title="Edit Brand Voice, Target Personas, Kill List, and Presets in Settings"
                            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border transition-colors ${hasBrandVoice || hasPersonas
                                ? 'border-border bg-background text-foreground-muted hover:text-foreground hover:border-purple-400/50'
                                : 'border-dashed border-border text-foreground-subtle hover:text-foreground'}`}
                        >
                            <Settings2 className="w-2.5 h-2.5 text-purple-300" />
                            <span>
                                {hasBrandVoice ? 'Voice ✓' : 'Voice'}
                                {hasPersonas ? ' · Personas ✓' : ''}
                                {killCount > 0 ? ` · Kill (${killCount})` : ''}
                            </span>
                        </button>
                    </div>
                </div>
            </div>

            {/* Collapsible Campaign Context drawer (stays mounted so in-flight link reads survive collapse) */}
            <CampaignContextPanel
                brief={brief}
                onBriefChange={onBriefChange}
                otherCampaigns={otherCampaigns}
                open={contextOpen}
                onClose={() => setContextOpen(false)}
            />

            {/* Structured Prompt Composer */}
            <div className="shrink-0 border-b border-border bg-background-secondary px-3 py-2.5 space-y-2.5">
                {/* Mode pills */}
                <div className="flex items-center justify-between flex-wrap gap-2">
                    <div className="inline-flex p-0.5 rounded-lg bg-background border border-border" role="tablist" aria-label="Copy output mode">
                        {OUTPUT_MODES.map(m => (
                            <button
                                key={m.id}
                                role="tab"
                                aria-selected={outputMode === m.id}
                                onClick={() => setOutputMode(m.id)}
                                disabled={busy}
                                className={`px-2 py-1 rounded-md text-[11px] font-medium transition-colors ${outputMode === m.id
                                    ? 'bg-purple-500/25 text-purple-100'
                                    : 'text-foreground-muted hover:text-foreground'}`}
                            >
                                {m.id === 'story' ? (
                                    <span className="inline-flex items-center gap-1"><BookOpen className="w-3 h-3" />{m.label}</span>
                                ) : m.label}
                            </button>
                        ))}
                    </div>
                </div>

                {/* Ad type picker if the current ad has no type yet */}
                {targetRow && needsType && !busy && outputMode !== 'story' && (
                    <div className="flex flex-wrap items-center gap-1.5 text-xs text-amber-200">
                        <span>Pick a type to fill {adNumber}:</span>
                        {adTypes.map(t => (
                            <button
                                key={t.id}
                                onClick={() => onSetAdType(targetRow.id, t.id as AdType)}
                                title={t.description}
                                className="px-2 py-0.5 rounded-full border border-amber-500/40 bg-amber-500/10 text-amber-100 hover:bg-amber-500/20 transition-colors text-[11px]"
                            >
                                {t.displayName}
                            </button>
                        ))}
                    </div>
                )}

                {/* Combinable Angle Preset Chips */}
                {outputMode !== 'story' && (
                    <div className="flex items-center flex-wrap gap-1">
                        {angleChips.map(chip => {
                            const active = chip.id === selectedAngleId;
                            return (
                                <button
                                    key={chip.id}
                                    type="button"
                                    onClick={() => setSelectedAngleId(active ? null : chip.id)}
                                    disabled={busy}
                                    title={chip.hint}
                                    className={`px-2 py-0.5 rounded-full text-[11px] border transition-colors ${active
                                        ? 'border-purple-400 bg-purple-500/25 text-purple-100 font-medium'
                                        : chip.custom
                                            ? 'border-purple-500/30 bg-purple-500/5 text-purple-200 hover:border-purple-400/60'
                                            : 'border-border bg-background text-foreground-muted hover:text-foreground hover:border-border-hover'}`}
                                >
                                    {chip.label}
                                </button>
                            );
                        })}
                        {onOpenSettings && (
                            <button
                                type="button"
                                onClick={onOpenSettings}
                                title="Add or edit custom angle presets in Settings → Copywriter"
                                className="inline-flex items-center gap-0.5 px-2 py-0.5 rounded-full text-[11px] border border-dashed border-border text-foreground-subtle hover:text-purple-200 hover:border-purple-400/50 transition-colors"
                            >
                                <Plus className="w-3 h-3" /> Preset
                            </button>
                        )}
                    </div>
                )}

                {/* Pinned Riff Banner */}
                {riffItem && (
                    <div className="flex items-start justify-between gap-2 px-2.5 py-1.5 rounded-lg border border-emerald-500/35 bg-emerald-500/10 text-[11px]">
                        <div className="min-w-0">
                            <span className="font-semibold text-emerald-300 uppercase text-[10px]">Riffing on {riffItem.type === 'headline' ? 'headline' : 'primary text'}</span>
                            <p className="text-foreground truncate mt-0.5">{riffItem.text}</p>
                        </div>
                        <button
                            onClick={() => setRiffItem(null)}
                            className="p-0.5 text-foreground-subtle hover:text-foreground shrink-0"
                            aria-label="Clear riff reference"
                        >
                            <X className="w-3.5 h-3.5" />
                        </button>
                    </div>
                )}

                {/* Single clean prompt/tweak input */}
                <textarea
                    ref={inputRef}
                    value={tweak}
                    onChange={e => setTweak(e.target.value)}
                    onKeyDown={e => {
                        if (e.key === 'Enter' && !e.shiftKey) {
                            e.preventDefault();
                            void runSingle();
                        }
                    }}
                    disabled={!targetRow || busy}
                    rows={outputMode === 'story' ? 3 : 2}
                    maxLength={5500}
                    placeholder={
                        !targetRow
                            ? 'Add an ad first'
                            : outputMode === 'story'
                                ? 'Describe the story (who it’s about, what happened, how the product fits)…'
                                : activeAngle
                                    ? `Optional tweak to combine with "${activeAngle.label}"…`
                                    : 'Optional direction or prompt tweak… (Enter to run)'
                    }
                    aria-label={outputMode === 'story' ? 'Story prompt' : 'Optional direction or prompt tweak'}
                    className="w-full max-h-40 px-2.5 py-2 rounded-lg bg-background-tertiary border border-border text-xs text-foreground placeholder:text-foreground-subtle focus:outline-none focus:border-purple-400 resize-y disabled:opacity-50"
                />

                {/* Action Bar: Primary CTA + Fill All Empty Ads + Stop */}
                <div className="flex items-center flex-wrap gap-2">
                    {busy ? (
                        <button
                            onClick={stopAll}
                            className="h-8 px-3 rounded-lg border border-red-400/50 bg-red-500/15 hover:bg-red-500/25 text-red-200 text-xs font-medium inline-flex items-center gap-1.5 transition-colors"
                        >
                            <Square className="w-3 h-3 fill-current" /> Stop
                        </button>
                    ) : (
                        <>
                            <button
                                onClick={() => void runSingle()}
                                disabled={!targetRow || (outputMode === 'story' && !tweak.trim())}
                                className="h-8 px-3 rounded-lg bg-purple-500 hover:bg-purple-600 disabled:opacity-40 text-white text-xs font-medium inline-flex items-center gap-1.5 transition-colors"
                            >
                                <Wand2 className="w-3.5 h-3.5" />
                                <span>{primaryCtaLabel}</span>
                            </button>

                            {rows.length > 1 && outputMode !== 'story' && (
                                <button
                                    onClick={() => void runFillAll()}
                                    disabled={fillableRows.length === 0}
                                    title={
                                        fillableRows.length > 0
                                            ? `Fill open slots across ${fillableRows.length} ad${fillableRows.length === 1 ? '' : 's'} using your active angle & tweak`
                                            : untypedRowCount > 0
                                                ? `${untypedRowCount} ad(s) need an ad type selected first`
                                                : 'Every ad is already filled for this mode'
                                    }
                                    className="h-8 px-2.5 rounded-lg border border-purple-400/50 bg-purple-500/10 hover:bg-purple-500/20 disabled:opacity-40 text-purple-200 text-xs font-medium inline-flex items-center gap-1.5 transition-colors"
                                >
                                    <Layers className="w-3.5 h-3.5" />
                                    <span>
                                        {fillableRows.length > 0
                                            ? `Fill all empty (${fillableRows.length})`
                                            : untypedRowCount > 0
                                                ? `Pick ad type to fill (${untypedRowCount})`
                                                : 'All ads filled'}
                                    </span>
                                </button>
                            )}

                            {outputMode !== 'story' && (
                                <label
                                    title={canFillTarget
                                        ? 'Drop generated copy straight into empty slots (never overwrites filled slots)'
                                        : 'No empty slots in this ad — results appear below to drag or swap in'}
                                    className={`inline-flex items-center gap-1.5 text-[11px] select-none ml-auto ${canFillTarget
                                        ? 'text-foreground-muted cursor-pointer hover:text-foreground'
                                        : 'text-foreground-subtle/60 cursor-default'}`}
                                >
                                    <input
                                        type="checkbox"
                                        checked={autoPlace}
                                        onChange={e => setAutoPlace(e.target.checked)}
                                        disabled={busy || !canFillTarget}
                                        className="rounded border-border accent-purple-500"
                                    />
                                    Auto-place generated copy
                                </label>
                            )}
                        </>
                    )}
                </div>

                {/* Batch Progress Strip (Fill All Empty Ads) */}
                {batchItems && (
                    <div className="p-2 rounded-lg border border-border bg-background space-y-1.5">
                        <div className="flex items-center justify-between text-[11px]">
                            <span className="font-medium text-foreground">
                                {batchRunning
                                    ? `Filling ${batchItems.filter(b => b.status === 'done').length + 1} of ${batchItems.length} ads…`
                                    : `Batch fill: ${batchItems.filter(b => b.status === 'done').length}/${batchItems.length} done`}
                            </span>
                            {!batchRunning && (
                                <button onClick={() => setBatchItems(null)} className="text-foreground-subtle hover:text-foreground">
                                    Dismiss
                                </button>
                            )}
                        </div>
                        <div className="space-y-1 max-h-28 overflow-y-auto">
                            {batchItems.map(item => (
                                <button
                                    key={item.rowId}
                                    type="button"
                                    onClick={() => onTargetRow?.(item.rowId)}
                                    className="w-full flex items-center justify-between gap-2 px-2 py-1 rounded bg-background-tertiary/70 hover:bg-background-tertiary text-[11px] text-left transition-colors"
                                >
                                    <span className="truncate text-foreground">{item.label}</span>
                                    <span className={`shrink-0 ${item.status === 'done'
                                        ? 'text-emerald-400'
                                        : item.status === 'writing'
                                            ? 'text-purple-300'
                                            : item.status === 'error'
                                                ? 'text-amber-400'
                                                : 'text-foreground-subtle'}`}
                                    >
                                        {item.status === 'writing' && <Loader2 className="w-3 h-3 inline animate-spin mr-1" />}
                                        {item.status === 'done' && <Check className="w-3 h-3 inline mr-0.5" />}
                                        {item.detail || item.status}
                                    </span>
                                </button>
                            ))}
                        </div>
                    </div>
                )}

                {cleared && (
                    <p role="status" className="flex items-center gap-2 text-xs text-foreground-muted">
                        Cleared history for this campaign.
                        <button onClick={undoClear} className="font-medium text-purple-300 hover:underline">Undo</button>
                    </p>
                )}
            </div>

            {/* Scrollable Results Workbench: Latest Run upfront + Collapsible Earlier Runs */}
            <div className="flex-1 min-h-0 overflow-y-auto px-3 py-3 space-y-3">
                {!latestEntry ? (
                    <div className="p-4 rounded-lg border border-dashed border-border text-center space-y-1.5">
                        <Sparkles className="w-5 h-5 text-purple-300 mx-auto" />
                        <p className="text-xs text-foreground-muted">
                            {outputMode === 'story' ? (
                                <>Describe the story above, then hit <strong className="text-foreground">Write story</strong>.</>
                            ) : !canFillTarget && !needsType ? (
                                <>This ad&apos;s slots are full. Hit <strong className="text-foreground">{primaryCtaLabel}</strong> for alternatives you can drag in.</>
                            ) : needsType ? (
                                <>Pick an ad type above to fill open slots, or hit <strong className="text-foreground">{primaryCtaLabel}</strong>.</>
                            ) : autoPlace ? (
                                <>
                                    Pick an angle, add an optional tweak, and hit <strong className="text-foreground">Fill</strong>
                                    {fillableRows.length > 0 ? <> or <strong className="text-foreground">Fill all empty</strong></> : null}
                                    {' '}to auto-place into empty slots.
                                </>
                            ) : (
                                <>Pick an angle and hit <strong className="text-foreground">{primaryCtaLabel}</strong> to review cards before placing.</>
                            )}
                        </p>
                        <p className="text-[11px] text-foreground-subtle">
                            {readyLinks === 0 && !notes.trim()
                                ? <>Add product links or notes in <button onClick={() => setContextOpen(true)} className="text-purple-300 hover:underline">Campaign Context</button> above for sharper copy.</>
                                : 'Your Brand Voice, Campaign Context, and imported Top Performers are ready.'}
                        </p>
                    </div>
                ) : (
                    <>
                        <EntryView
                            key={latestEntry.id}
                            entry={latestEntry}
                            target={target}
                            showPrompt={showPromptFor === latestEntry.id}
                            onTogglePrompt={() => setShowPromptFor(showPromptFor === latestEntry.id ? null : latestEntry.id)}
                            onOpenContext={() => setContextOpen(true)}
                            onRiff={item => {
                                setRiffItem(item);
                                void runSingle({ forceWrite: true, customDirection: riffInstruction(item) });
                            }}
                        />

                        {showFollowUps && (
                            <div className="flex items-center flex-wrap gap-1.5 pt-1">
                                <span className="text-[11px] text-foreground-subtle">Nudge:</span>
                                {followUps.map(s => (
                                    <button
                                        key={s.label}
                                        onClick={() => void runSingle({ forceWrite: true, customDirection: s.text })}
                                        className="px-2 py-0.5 rounded-full border border-border bg-background-tertiary text-[11px] text-foreground-muted hover:text-foreground hover:border-purple-400/50 transition-colors"
                                    >
                                        {s.label}
                                    </button>
                                ))}
                            </div>
                        )}
                    </>
                )}

                {/* Collapsible Earlier Runs */}
                {earlierEntries.length > 0 && (
                    <div className="border-t border-border/60 pt-2">
                        <div className="flex items-center justify-between">
                            <button
                                onClick={() => setHistoryOpen(o => !o)}
                                aria-expanded={historyOpen}
                                className="inline-flex items-center gap-1 text-xs font-medium text-foreground-muted hover:text-foreground"
                            >
                                <ChevronRight className={`w-3.5 h-3.5 transition-transform ${historyOpen ? 'rotate-90' : ''}`} />
                                Earlier runs ({earlierEntries.length})
                            </button>
                            {!busy && (
                                <button
                                    onClick={clearConversation}
                                    className="text-[11px] text-foreground-subtle hover:text-foreground"
                                >
                                    Clear all
                                </button>
                            )}
                        </div>
                        {historyOpen && (
                            <div className="mt-3 space-y-4">
                                {earlierEntries.map(entry => (
                                    <EntryView
                                        key={entry.id}
                                        entry={entry}
                                        target={target}
                                        showPrompt={showPromptFor === entry.id}
                                        onTogglePrompt={() => setShowPromptFor(showPromptFor === entry.id ? null : entry.id)}
                                        onOpenContext={() => setContextOpen(true)}
                                        onRiff={item => {
                                            setRiffItem(item);
                                            void runSingle({ forceWrite: true, customDirection: riffInstruction(item) });
                                        }}
                                    />
                                ))}
                            </div>
                        )}
                    </div>
                )}

                {latestEntry && earlierEntries.length === 0 && !busy && (
                    <div className="flex justify-end pt-1">
                        <button
                            onClick={clearConversation}
                            className="text-[11px] text-foreground-subtle hover:text-foreground"
                        >
                            Clear result
                        </button>
                    </div>
                )}
            </div>
        </div>
    );
});

// ─── One Result Entry ───────────────────────────────────────────

function EntryView({ entry, target, showPrompt, onTogglePrompt, onOpenContext, onRiff }: {
    entry: Entry;
    target: CopyTarget;
    showPrompt: boolean;
    onTogglePrompt: () => void;
    onOpenContext: () => void;
    onRiff: (item: CopyItem) => void;
}) {
    const [useNote, showUseNote] = useUseNote();
    const [optionsOpen, setOptionsOpen] = useState(!entry.filled?.ok);

    return (
        <div className="space-y-2">
            {/* Header strip */}
            <div className="flex items-start justify-between gap-2 text-xs">
                <div className="min-w-0">
                    <span className="font-medium text-foreground">{entry.rowLabel}</span>
                    {entry.angleLabel && (
                        <span className="ml-1.5 px-1.5 py-0.5 rounded bg-purple-500/15 text-purple-300 text-[10px]">
                            {entry.angleLabel}
                        </span>
                    )}
                </div>
                {entry.prompt && (
                    <button
                        onClick={onTogglePrompt}
                        className="shrink-0 inline-flex items-center gap-1 text-[10px] text-foreground-subtle hover:text-foreground"
                    >
                        <Code2 className="w-3 h-3" /> {showPrompt ? 'Hide prompt' : 'Prompt'}
                    </button>
                )}
            </div>

            {showPrompt && entry.prompt && <PromptView prompt={entry.prompt} />}

            {entry.status === 'reading' && (
                <div className="flex items-center gap-2 text-xs text-foreground-muted py-1">
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-purple-300" /> Reading destination page…
                </div>
            )}

            {entry.status === 'writing' && (
                <div className="space-y-1.5">
                    <div className="flex items-center gap-2 text-xs text-purple-300">
                        <Loader2 className="w-3.5 h-3.5 animate-spin" /> Writing copy…
                    </div>
                    {entry.raw && (
                        <pre className="p-2.5 rounded-lg bg-background-tertiary border border-border text-xs text-foreground-muted whitespace-pre-wrap font-sans max-h-48 overflow-y-auto">
                            {entry.raw}
                        </pre>
                    )}
                </div>
            )}

            {entry.status === 'error' && (
                <p className="text-xs text-amber-400 bg-amber-500/10 border border-amber-500/25 rounded-lg px-2.5 py-2">
                    {entry.error}
                </p>
            )}

            {entry.status === 'done' && (
                <div className="space-y-2">
                    {entry.filled && (
                        <div className={`flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg text-xs border ${entry.filled.ok
                            ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                            : 'border-amber-500/30 bg-amber-500/10 text-amber-300'}`}
                        >
                            <span>{entry.filled.message}</span>
                            <button
                                onClick={() => setOptionsOpen(o => !o)}
                                className="shrink-0 text-[11px] underline hover:opacity-80"
                            >
                                {optionsOpen ? 'Hide cards' : `View ${entry.items.length}`}
                            </button>
                        </div>
                    )}

                    {optionsOpen && entry.items.length > 0 && (
                        <div className="space-y-1.5">
                            {entry.items.map(item => (
                                <Draggable key={item.id} item={item}>
                                    <div className={`group p-2.5 rounded-lg border bg-background-tertiary transition-colors ${COPY_TYPE[item.type].border}`}>
                                        <p className="text-xs text-foreground whitespace-pre-wrap leading-relaxed">{item.text}</p>
                                        <div className="flex items-center justify-between gap-2 mt-2">
                                            <div className="flex items-center gap-1.5 text-[10px]">
                                                <span className={`font-medium uppercase ${COPY_TYPE[item.type].text}`}>
                                                    {COPY_TYPE[item.type].label}
                                                </span>
                                                <span className="text-foreground-subtle tabular-nums">{item.text.length} chars</span>
                                            </div>
                                            <div className="flex items-center gap-1">
                                                <button
                                                    onMouseDown={e => e.stopPropagation()}
                                                    onClick={() => onRiff(item)}
                                                    title="Riff variations on this line"
                                                    className="px-1.5 py-0.5 rounded text-[10px] text-purple-300 hover:bg-purple-500/20 transition-colors inline-flex items-center gap-0.5"
                                                >
                                                    <Sparkles className="w-2.5 h-2.5" /> Riff
                                                </button>
                                                <UseButton item={item} target={target} onResult={r => showUseNote(item.id, r)} />
                                            </div>
                                        </div>
                                        <UseNote note={useNote} id={item.id} />
                                    </div>
                                </Draggable>
                            ))}
                        </div>
                    )}

                    {entry.used && <UsedLine used={entry.used} onOpenContext={onOpenContext} />}
                </div>
            )}
        </div>
    );
}

function UsedLine({ used, onOpenContext }: { used: UsedContext; onOpenContext: () => void }) {
    const bits: string[] = [];
    if (used.brand) bits.push('Brand voice');
    if (used.links > 0) bits.push(`${used.links} link${used.links === 1 ? '' : 's'}`);
    if (used.notes) bits.push('Notes');
    if (used.landing === 'read') bits.push('Destination page');
    if (used.topCopy > 0) bits.push(`${used.topCopy} top performers`);

    return (
        <div className="text-[10px] text-foreground-subtle space-y-0.5">
            <p>Used: {bits.length > 0 ? bits.join(' · ') : 'this ad only'}</p>
            {used.linksNotRead > 0 && (
                <p className="text-amber-400">
                    {used.linksNotRead} context link{used.linksNotRead === 1 ? '' : 's'} not read.{' '}
                    <button onClick={onOpenContext} className="underline">Check Context</button>
                </p>
            )}
            {used.landing === 'failed' && used.landingError && (
                <p className="text-amber-400">Destination page skipped: {used.landingError}</p>
            )}
        </div>
    );
}

function PromptView({ prompt }: { prompt: { system: string; messages: { role: string; content: string }[] } }) {
    return (
        <div className="p-2 rounded-lg bg-background border border-border text-[10px] text-foreground-muted space-y-2 max-h-64 overflow-y-auto font-mono">
            <div>
                <p className="text-purple-300 font-semibold mb-0.5">SYSTEM</p>
                <pre className="whitespace-pre-wrap">{prompt.system}</pre>
            </div>
            {prompt.messages.map((m, i) => (
                <div key={i} className="border-t border-border/50 pt-1.5">
                    <p className="text-purple-300 font-semibold mb-0.5">{m.role.toUpperCase()}</p>
                    <pre className="whitespace-pre-wrap">{m.content}</pre>
                </div>
            ))}
        </div>
    );
}
