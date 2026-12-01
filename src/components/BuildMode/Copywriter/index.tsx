'use client';

import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { BookOpen, ChevronDown, Code2, Loader2, Send, Square, Wand2 } from 'lucide-react';
import type { AdRow, AdType, AdTypeConfig, CampaignBrief, CopyItem, GlobalPromptSettings } from '@/types';
import type { CopyContextPage, CopyTurn, CopyWinner } from '@/types/copywriter';
import { Draggable } from '@/lib/dnd';
import { fetchContextPages, writeCopy, type CopyUsage } from '@/lib/ai/copywriter';
import { buildMessages, buildSystemPrompt, COPY_FOLLOW_UPS, countPhrase, fillCounts, fillInstruction, FILL_ANGLES, KILL_LIST_MAX, longFormInstruction, KILL_TERM_MAX, historyWindow, SETTINGS_TEXT_MAX } from '@/lib/ai/prompts';
import { normalizePageUrl, rowContextFor, rowLabel, teamPicks } from '@/lib/ai/rowContext';
import { UseButton, UseNote, useUseNote, type CopyTarget, type UseCopyResult } from '../CopyTarget';
import { notesFor, upsertPages } from '../CampaignContext';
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
    globalSettings: GlobalPromptSettings;
    /** The selected ad (picked at the top of the Palette): Use adds a result to it. */
    target: CopyTarget;
    /** Open the campaign's Context (links and notes), which lives on the Assembly Line. */
    onOpenContext: () => void;
    /** The Palette's Top Performers, best first: shared context for every row. */
    topCopy: CopyWinner[];
    /** Whether the Palette is open on this tab (it stays mounted so the conversation survives). */
    visible: boolean;
    /** Fill this ad: put up to `counts` of the results in the row's empty slots, in order. */
    onFill?: (rowId: string, items: CopyItem[], counts: { headlines: number; primaryTexts: number }) => UseCopyResult;
    /** The team's ad types, offered when the ad has none yet (Fill needs one). */
    adTypes: AdTypeConfig[];
    onSetAdType: (rowId: string, type: AdType) => void;
}

export interface CopywriterHandle {
    /** A row's sparkle button: focus the box. */
    open: () => void;
    /** "Riff on this" from a Palette card: write variations of it for the target row. */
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
    status: 'reading' | 'writing' | 'done' | 'error';
    raw: string;
    items: ResultItem[];
    error?: string;
    /** Fill this ad: how many of each it asked for, then what landed in the row. */
    fill?: { headlines: number; primaryTexts: number };
    filled?: UseCopyResult;
    usage?: CopyUsage;
    prompt?: { system: string; messages: { role: string; content: string }[] };
    used?: UsedContext;
}

/** What actually went into a write, shown on its result so nobody has to dig in the prompt. */
interface UsedContext {
    brand: boolean;           // brand voice or target personas set in Settings
    notes: boolean;
    links: number;            // Context links whose page text was sent
    linksNotRead: number;     // Context links with no text (failed or still reading)
    landing: 'read' | 'failed' | 'none';
    landingError?: string;
    topCopy: number;
}

// A landing page that failed to read is retried after this long, not on every write.
const RETRY_FAILED_PAGE_MS = 10 * 60 * 1000;
// A landing page read successfully is read again after this long, so a changed
// price or offer reaches the copywriter (Context links have Read again).
const REFRESH_PAGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Each campaign's conversation, kept in memory for the browser session. The
 * panel unmounts when you switch to Review or another campaign; this brings the
 * conversation back when you return. A reload still starts fresh.
 */
const sessions = new Map<string, { entries: Entry[]; turns: CopyTurn[] }>();

function restoredEntries(campaignId: string): Entry[] {
    // A write that was cut off by leaving Build can't resume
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
    globalSettings,
    target,
    onOpenContext,
    topCopy,
    visible,
    onFill,
    adTypes,
    onSetAdType,
}, ref) {
    const [instruction, setInstruction] = useState('');
    /** Long-form story: its own box above the actions, with Write story and Cancel. */
    const [storyOpen, setStoryOpen] = useState(false);
    const [story, setStory] = useState('');
    const storyRef = useRef<HTMLTextAreaElement>(null);
    /** Start over keeps the cleared conversation for a few seconds, so it can be undone. */
    const [cleared, setCleared] = useState<{ entries: Entry[]; turns: CopyTurn[] } | null>(null);
    const [entries, setEntries] = useState<Entry[]>(() => restoredEntries(campaignId));
    const [turns, setTurns] = useState<CopyTurn[]>(() => sessions.get(campaignId)?.turns ?? []);
    useEffect(() => { sessions.set(campaignId, { entries, turns }); }, [campaignId, entries, turns]);
    const [showPromptFor, setShowPromptFor] = useState<string | null>(null);
    const abortRef = useRef<AbortController | null>(null);
    const busyRef = useRef(false); // guards double clicks before the next render
    const inputRef = useRef<HTMLTextAreaElement>(null);
    const bodyRef = useRef<HTMLDivElement>(null);
    const entryCountRef = useRef(0);

    const targetIndex = rows.findIndex(r => r.id === targetRowId);
    const targetRow = targetIndex >= 0 ? rows[targetIndex] : null;
    const links = useMemo(() => brief.contextLinks ?? [], [brief.contextLinks]);
    const pages = useMemo(() => brief.contextPages ?? [], [brief.contextPages]);
    const busy = entries.some(e => e.status === 'reading' || e.status === 'writing');
    const notes = notesFor(brief);
    const toFill = targetRow ? fillCounts(targetRow) : { headlines: 0, primaryTexts: 0 };
    // The type decides how many slots publish (a carousel: one headline per card), so it comes first.
    const needsType = !!targetRow && !targetRow.adType;
    const canFill = !needsType && toFill.headlines + toFill.primaryTexts > 0;
    // Some angles need something to work from: imported top performers, or copy already in the ad
    const adSlots = targetRow ? [...targetRow.slots.headlines, ...targetRow.slots.primaryTexts] : [];
    const hasTopCopy = topCopy.length > 0 || adSlots.some(s => s?.masterItem.source === 'historical');
    const hasAdCopy = adSlots.some(Boolean);
    const followUps = COPY_FOLLOW_UPS.filter(s => hasTopCopy || !s.needsTopCopy);
    const typed = instruction.trim();
    // Fill's menu: no angle, then the angles that fit this ad. Anything typed in the box rides along.
    const fillOptions: FillOption[] = [
        { label: 'Any angle', hint: typed ? `Mixed, plus what you typed: “${typed}”` : 'Mixed angles, formats and lengths', text: '' },
        ...FILL_ANGLES.filter(a => (hasTopCopy || !a.needsTopCopy) && (hasAdCopy || !a.needsAdCopy)),
    ];
    const fillWith = (angle: string) => { setStoryOpen(false); write([angle, typed].filter(Boolean).join(' '), 'fill'); };
    const toggleStory = () => {
        if (storyOpen) { setStoryOpen(false); return; }
        setStoryOpen(true);
        requestAnimationFrame(() => storyRef.current?.focus());
    };
    const writeStory = () => {
        const text = story.trim();
        if (!text) { storyRef.current?.focus(); return; }
        setStoryOpen(false);
        setStory('');
        write(text, 'story');
    };
    const send = () => { write(instruction); };
    const adNumber = targetIndex >= 0 ? String(targetIndex + 1).padStart(2, '0') : '';

    // Follow new results: jump to a new entry, and keep up with streaming text
    // unless the reader has scrolled up to look at something.
    useEffect(() => {
        const el = bodyRef.current;
        // Nothing to follow yet: keep the intro and its Context link in view.
        if (!el || !visible || entries.length === 0) return;
        const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 160;
        if (nearBottom || entries.length !== entryCountRef.current) el.scrollTop = el.scrollHeight;
        entryCountRef.current = entries.length;
    }, [entries, visible]);

    useEffect(() => () => abortRef.current?.abort(), []);

    const pageFor = useCallback(
        (url: string) => pages.find(p => normalizePageUrl(p.url) === normalizePageUrl(url)),
        [pages],
    );

    const patchEntry = useCallback((id: string, patch: Partial<Entry>) => {
        setEntries(prev => prev.map(e => (e.id === id ? { ...e, ...patch } : e)));
    }, []);

    // ─── Writing ────────────────────────────────────────────────

    const write = useCallback(async (text: string, mode?: 'fill' | 'story') => {
        if (!targetRow || busyRef.current) return;
        const fill = mode === 'fill' ? fillCounts(targetRow) : undefined;
        if (fill && fill.headlines + fill.primaryTexts === 0) return;
        busyRef.current = true;
        // Created up front so Stop also works while the landing page is read.
        const controller = new AbortController();
        abortRef.current = controller;
        const rawAsk = fill ? fillInstruction(fill, text)
            : mode === 'story' ? longFormInstruction(text)
                : text.trim() || 'Write strong options for this ad.';
        const ask = rawAsk.slice(0, 6000);
        const entryId = `w-${Date.now()}`;
        const label = rowLabel(targetRow, targetIndex);
        setEntries(prev => [...prev, { id: entryId, rowId: targetRow.id, rowLabel: label, instruction: ask, status: 'writing', raw: '', items: [], fill }]);
        setCleared(null);
        if (mode !== 'story') setInstruction('');

        // Read the row's destination page once per campaign; every row shares it.
        let knownPages = pages;
        const url = targetRow.slots.destinationUrl?.trim();
        const isLink = !!url && /^https?:\/\//i.test(url);
        const known = url ? pageFor(url) : undefined;
        const age = known ? Date.now() - Date.parse(known.fetchedAt) : 0;
        const retry = !!known && (!Number.isFinite(age) || (known.error ? age > RETRY_FAILED_PAGE_MS : age > REFRESH_PAGE_MS));
        if (url && isLink && (!known || retry)) {
            patchEntry(entryId, { status: 'reading' });
            try {
                const fresh = await fetchContextPages([url], controller.signal);
                if (!controller.signal.aborted) {
                    knownPages = upsertPages(pages, fresh, links);
                    onBriefChange(b => ({ ...b, contextPages: upsertPages(b.contextPages ?? [], fresh, b.contextLinks ?? []) }));
                }
            } catch { /* write without it */ }
            if (controller.signal.aborted) {
                patchEntry(entryId, { status: 'error', error: 'Stopped.' });
                if (abortRef.current === controller) abortRef.current = null;
                busyRef.current = false;
                return;
            }
            patchEntry(entryId, { status: 'writing' });
        }

        const linkPages = links
            .map(l => knownPages.find(p => normalizePageUrl(p.url) === normalizePageUrl(l)))
            .filter((p): p is CopyContextPage => !!p && !!p.text);
        const row = { ...rowContextFor(targetRow, targetIndex, knownPages), teamPicks: teamPicks(rows, targetIndex, topCopy) };
        const landingPage = url ? knownPages.find(p => normalizePageUrl(p.url) === normalizePageUrl(url)) : undefined;
        const used: UsedContext = {
            brand: !!(globalSettings.brandVoice?.trim() || globalSettings.targetPersonas?.trim()),
            notes: !!notes.trim(),
            links: linkPages.length,
            linksNotRead: links.length - linkPages.length,
            landing: row.destinationPage ? 'read' : url ? 'failed' : 'none',
            landingError: row.destinationPage || !url ? undefined
                : !isLink ? 'the destination URL needs to start with https://'
                : landingPage?.error || 'it could not be read',
            topCopy: topCopy.length,
        };
        const input = {
            // Settings saved before Nov 2026 can be longer than the route accepts.
            brandVoice: (globalSettings.brandVoice ?? '').slice(0, SETTINGS_TEXT_MAX),
            targetPersonas: (globalSettings.targetPersonas ?? '').slice(0, SETTINGS_TEXT_MAX),
            killList: (globalSettings.killList ?? []).slice(0, KILL_LIST_MAX).map(w => w.slice(0, KILL_TERM_MAX)),
            campaign: { notes, pages: linkPages, topCopy },
            turns,
            row,
            instruction: ask,
            kind: fill ? 'fill' as const : mode === 'story' ? 'story' as const : 'write' as const,
            model: copyModelKey(globalSettings.copyModel),
        };
        const prompt = {
            system: buildSystemPrompt(input.brandVoice, input.targetPersonas, input.killList),
            messages: buildMessages(input.campaign, input.turns, input.row, input.instruction),
        };
        patchEntry(entryId, { prompt, used });

        try {
            const result = await writeCopy(input, raw => patchEntry(entryId, { raw }), controller.signal, mode === 'story' ? 'primary_text' : undefined);
            if (controller.signal.aborted) {
                patchEntry(entryId, { status: 'error', error: 'Stopped.' });
                return;
            }
            const now = Date.now();
            const items: ResultItem[] = result.items.map((item, i) => ({
                id: `ai-${now}-${i}`,
                text: item.text,
                type: item.type,
                source: 'ai_generated',
                createdAt: new Date(),
            }));
            // Fill this ad: the results go into the row's empty slots, in order, up to what was asked.
            const filled = fill && onFill && items.length > 0 ? onFill(targetRow.id, items, fill) : undefined;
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
            // Only record usable turns in history, and if any output was dropped
            // by the kill list, re-serialize only kept items so Gemini isn't
            // primed to repeat banned words on the next turn.
            if (items.length > 0) {
                const assistantContent = (result.droppedByKillList > 0
                    ? items.map(item => `${item.type === 'headline' ? '[H]' : '[P]'} ${item.text}`).join('\n---\n')
                    : result.raw
                ).slice(0, 30000);
                setTurns(prev => historyWindow([
                    ...prev,
                    { role: 'user' as const, content: `AD: ${label}\nINSTRUCTION: ${ask}`.slice(0, 30000) },
                    { role: 'assistant' as const, content: assistantContent },
                ]));
            }
        } catch (err) {
            const aborted = controller.signal.aborted;
            patchEntry(entryId, { status: 'error', error: aborted ? 'Stopped.' : err instanceof Error ? err.message : 'The copywriter failed' });
        } finally {
            if (abortRef.current === controller) abortRef.current = null;
            busyRef.current = false;
        }
    }, [targetRow, targetIndex, rows, pages, pageFor, links, notes, topCopy, turns, globalSettings, onBriefChange, patchEntry, onFill]);

    useImperativeHandle(ref, () => ({
        open: () => { requestAnimationFrame(() => inputRef.current?.focus()); },
        riff: (item: CopyItem) => { write(riffInstruction(item)); },
    }), [write]);

    const clearConversation = () => {
        abortRef.current?.abort();
        setCleared({ entries, turns });
        setEntries([]);
        setTurns([]);
        setStoryOpen(false);
    };
    const undoClear = () => {
        if (!cleared) return;
        setEntries(cleared.entries);
        setTurns(cleared.turns);
        setCleared(null);
    };
    // Undo stays offered for a few seconds
    useEffect(() => {
        if (!cleared) return;
        const t = setTimeout(() => setCleared(null), 8000);
        return () => clearTimeout(t);
    }, [cleared]);

    const lastDone = [...entries].reverse().find(e => e.status === 'done');
    const showFollowUps = !!lastDone && !busy;

    // ─── Render ─────────────────────────────────────────────────

    return (
        <div className="@container flex-1 min-h-0 flex flex-col">
            {/* The conversation (the selected ad is picked above, for the whole Palette) */}
            <div ref={bodyRef} className="flex-1 min-h-0 overflow-y-auto px-3 py-3 space-y-4">
                {entries.length === 0 ? (
                    <p className="text-xs text-foreground-subtle leading-relaxed">
                        Writes <span className={COPY_TYPE.headline.text}>headlines</span> and <span className={COPY_TYPE.primary_text.text}>primary text</span> for the selected ad. Add product links in <button onClick={onOpenContext} className="text-purple-300 hover:underline">Campaign Context</button> for sharper copy.
                    </p>
                ) : (
                    entries.map(entry => (
                        <EntryView
                            key={entry.id}
                            entry={entry}
                            target={target}
                            showPrompt={showPromptFor === entry.id}
                            onTogglePrompt={() => setShowPromptFor(showPromptFor === entry.id ? null : entry.id)}
                            onOpenContext={onOpenContext}
                        />
                    ))
                )}
            </div>

            {/* Ask: one action row that looks the same before and after Start over */}
            <div className="border-t border-border bg-background-secondary px-3 py-2.5 space-y-2">
                {targetRow && needsType && !busy && (
                    <div className="flex flex-wrap items-center gap-1.5 text-xs text-amber-200">
                        <span>Pick a type to fill {adNumber}:</span>
                        {adTypes.map(t => (
                            <button
                                key={t.id}
                                onClick={() => onSetAdType(targetRow.id, t.id as AdType)}
                                title={t.description}
                                className="px-2.5 py-1 rounded-full border border-amber-500/40 bg-amber-500/10 text-amber-100 hover:bg-amber-500/20 transition-colors"
                            >
                                {t.displayName}
                            </button>
                        ))}
                    </div>
                )}
                {targetRow && !needsType && !canFill && !busy && (
                    <p className="text-xs text-foreground-muted">{adNumber} is full. Ask below for more options.</p>
                )}
                {storyOpen && (
                    <div className="p-2.5 rounded-lg border border-purple-500/40 bg-purple-500/10 space-y-2">
                        <p className="flex items-center gap-1.5 text-xs font-medium text-purple-200">
                            <BookOpen className="w-3.5 h-3.5" /> Long-form story for {adNumber}
                        </p>
                        <textarea
                            ref={storyRef}
                            value={story}
                            onChange={e => setStory(e.target.value)}
                            onKeyDown={e => { if (e.key === 'Escape') setStoryOpen(false); }}
                            maxLength={5500}
                            rows={4}
                            placeholder="What's the story? Who it's about, what happened, how the product fits…"
                            className="w-full max-h-60 px-3 py-2 rounded-lg bg-background-tertiary border border-border text-sm text-foreground placeholder:text-foreground-subtle focus:outline-none focus:border-purple-400 resize-y"
                        />
                        <div className="flex justify-end gap-2">
                            <button onClick={() => setStoryOpen(false)} className="h-8 px-3 rounded-lg border border-border text-xs text-foreground-muted hover:text-foreground">
                                Cancel
                            </button>
                            <button
                                onClick={writeStory}
                                disabled={!story.trim() || busy}
                                className="h-8 px-3 rounded-lg bg-purple-500 hover:bg-purple-600 disabled:opacity-40 text-xs font-medium text-white"
                            >
                                Write story
                            </button>
                        </div>
                    </div>
                )}
                {cleared && (
                    <p role="status" className="flex items-center gap-2 text-xs text-foreground-muted">
                        Conversation cleared for this campaign.
                        <button onClick={undoClear} className="font-medium text-purple-300 hover:underline">Undo</button>
                    </p>
                )}
                {!busy && (
                    <div className="flex flex-wrap items-center gap-1.5">
                        <FillMenu
                            disabled={!canFill}
                            note={canFill ? `Writes ${countPhrase(toFill)} into its empty slots` : ''}
                            options={fillOptions}
                            onPick={fillWith}
                        />
                        <button
                            onClick={toggleStory}
                            disabled={!targetRow}
                            aria-expanded={storyOpen}
                            title="One story-driven long read, from a story you tell it"
                            className={`flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-medium border border-purple-500/40 text-purple-200 disabled:opacity-40 transition-colors ${storyOpen ? 'bg-purple-500/30' : 'hover:bg-purple-500/10'}`}
                        >
                            <BookOpen className="w-3 h-3" /> Long-form story
                        </button>
                        {showFollowUps && followUps.map(s => (
                            <button
                                key={s.label}
                                onClick={() => write(s.text)}
                                disabled={!targetRow}
                                title={s.text}
                                className="px-2.5 py-1 rounded-full text-xs border border-border text-foreground-muted hover:text-foreground hover:border-border-hover disabled:opacity-40 transition-colors"
                            >
                                {s.label}
                            </button>
                        ))}
                        {entries.length > 0 && (
                            <button onClick={clearConversation} className="ml-auto px-2 py-1 text-xs text-foreground-subtle hover:text-foreground">
                                Start over
                            </button>
                        )}
                    </div>
                )}
                <div className="flex items-end gap-2">
                    <textarea
                        ref={inputRef}
                        value={instruction}
                        onChange={e => setInstruction(e.target.value)}
                        onKeyDown={e => {
                            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
                        }}
                        rows={2}
                        placeholder={!targetRow ? 'Add a row to start writing'
                            : typed ? '' : `Ask for copy for ${rowLabel(targetRow, targetIndex)}…`}
                        disabled={!targetRow}
                        className="flex-1 min-h-9 max-h-40 px-3 py-2 rounded-lg bg-background-tertiary border border-border text-sm text-foreground placeholder:text-foreground-subtle focus:outline-none focus:border-purple-400 resize-y"
                    />
                    {busy ? (
                        <button
                            onClick={() => abortRef.current?.abort()}
                            className="h-9 px-3 rounded-lg border border-border text-sm text-foreground-muted hover:text-foreground flex items-center gap-1.5"
                        >
                            <Square className="w-3.5 h-3.5" /> Stop
                        </button>
                    ) : (
                        <button
                            onClick={send}
                            disabled={!targetRow}
                            className="h-9 px-3 rounded-lg bg-purple-500 hover:bg-purple-600 disabled:opacity-40 text-sm font-medium text-white flex items-center gap-1.5 whitespace-nowrap"
                        >
                            <Send className="w-3.5 h-3.5" /> Write
                        </button>
                    )}
                </div>
            </div>
        </div>
    );
});

// ─── Pieces ─────────────────────────────────────────────────────

interface FillOption {
    label: string;
    hint: string;
    /** The direction sent with Fill; empty for no particular angle. */
    text: string;
}

/** Fill this ad: opens a short menu of angles; a pick fills the ad straight away. */
function FillMenu({ disabled, note, options, onPick }: {
    disabled: boolean;
    /** What Fill will write. */
    note: string;
    options: FillOption[];
    onPick: (direction: string) => void;
}) {
    const [open, setOpen] = useState(false);
    const isOpen = open && !disabled;
    const ref = useRef<HTMLDivElement>(null);

    useEffect(() => {
        if (!isOpen) return;
        const onDown = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
        const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
        document.addEventListener('mousedown', onDown);
        document.addEventListener('keydown', onKey);
        return () => {
            document.removeEventListener('mousedown', onDown);
            document.removeEventListener('keydown', onKey);
        };
    }, [isOpen]);

    const toggle = () => setOpen(o => !o);
    return (
        <div ref={ref} className="relative inline-block">
            <button
                onClick={toggle}
                disabled={disabled}
                title={note}
                aria-haspopup="menu"
                aria-expanded={isOpen}
                className="flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold bg-purple-500 text-white hover:bg-purple-600 disabled:opacity-40 disabled:hover:bg-purple-500 transition-colors"
            >
                <Wand2 className="w-3 h-3" /> Fill this ad <ChevronDown className="w-3 h-3" />
            </button>
            {isOpen && (
                <div
                    role="menu"
                    aria-label="Fill with"
                    className="absolute z-30 left-0 bottom-full mb-1 w-72 max-h-[60vh] overflow-y-auto p-1 rounded-lg border border-border bg-surface-secondary shadow-2xl"
                >
                    <p className="px-2.5 pt-1.5 pb-1 text-[11px] font-medium text-foreground-subtle">Fill with…</p>
                    {options.map(o => (
                        <button
                            key={o.label}
                            role="menuitem"
                            onClick={() => { setOpen(false); onPick(o.text); }}
                            className="w-full text-left px-2.5 py-1.5 rounded-md hover:bg-purple-500/10 focus:bg-purple-500/10 focus:outline-none"
                        >
                            <span className="block text-sm text-foreground">{o.label}</span>
                            <span className="block text-xs text-foreground-subtle truncate">{o.hint}</span>
                        </button>
                    ))}
                </div>
            )}
        </div>
    );
}

function UsedLine({ used, onOpenContext }: { used: UsedContext; onOpenContext: () => void }) {
    const parts = [
        used.brand && 'Brand voice',
        used.notes && 'Notes',
        used.links > 0 && `${used.links} link${used.links === 1 ? '' : 's'}`,
        used.landing === 'read' && 'Landing page',
        used.topCopy > 0 && `${used.topCopy} top performers`,
    ].filter(Boolean);
    return (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-foreground-subtle">
            <span>Used: {parts.length > 0 ? parts.join(' · ') : 'nothing beyond the row itself'}</span>
            {used.landing === 'failed' && <span className="text-amber-400">Landing page not used: {used.landingError}</span>}
            {used.linksNotRead > 0 && (
                <button onClick={onOpenContext} className="text-amber-400 hover:underline">
                    {used.linksNotRead} Context link{used.linksNotRead === 1 ? '' : 's'} not read
                </button>
            )}
            {used.links === 0 && used.linksNotRead === 0 && (
                <button onClick={onOpenContext} className="text-purple-300 hover:underline">Add product or landing page links</button>
            )}
        </div>
    );
}

function EntryView({ entry, target, showPrompt, onTogglePrompt, onOpenContext }: {
    entry: Entry;
    target: CopyTarget;
    showPrompt: boolean;
    onTogglePrompt: () => void;
    onOpenContext: () => void;
}) {
    const [useNote, showUseNote] = useUseNote();
    // A Fill already put its copy in the ad, so its pieces stay folded behind one line
    const [showItems, setShowItems] = useState(!entry.fill);
    const groups = (['headline', 'primary_text'] as const).map(type => ({ type, style: COPY_TYPE[type] }));
    return (
        <div className="space-y-2">
            <div className="flex items-center gap-2 text-xs">
                <span className="shrink-0 whitespace-nowrap px-1.5 py-0.5 rounded bg-purple-500/15 text-purple-300 font-medium">{entry.rowLabel}</span>
                <span className="text-foreground-muted truncate">{entry.instruction}</span>
                {entry.prompt && (
                    <button onClick={onTogglePrompt} className="ml-auto shrink-0 flex items-center gap-1 text-foreground-subtle hover:text-foreground" title="Show the prompt sent to Gemini">
                        <Code2 className="w-3 h-3" /> Prompt
                    </button>
                )}
            </div>

            {entry.used && <UsedLine used={entry.used} onOpenContext={onOpenContext} />}

            {showPrompt && entry.prompt && (
                <pre className="max-h-60 overflow-auto p-2 rounded bg-background text-[10px] leading-relaxed text-foreground-muted whitespace-pre-wrap border border-border">
                    {`SYSTEM\n${entry.prompt.system}\n\n${entry.prompt.messages.map(m => `${m.role.toUpperCase()}\n${m.content}`).join('\n\n')}`}
                    {entry.usage && `\n\n— ${entry.usage.model}: ${entry.usage.inputTokens.toLocaleString()} input tokens (${entry.usage.cachedTokens.toLocaleString()} cached), ${entry.usage.outputTokens.toLocaleString()} output`}
                </pre>
            )}

            {(entry.status === 'reading' || entry.status === 'writing') && (
                <div className="p-3 rounded-lg border border-purple-500/20 bg-background text-xs text-foreground-muted">
                    <div className="flex items-center gap-1.5 text-purple-300 mb-1">
                        <Loader2 className="w-3 h-3 animate-spin" />
                        {entry.status === 'reading' ? 'Reading the landing page…' : 'Writing…'}
                    </div>
                    {entry.raw && <p className="whitespace-pre-wrap font-mono text-[11px]">{entry.raw}</p>}
                </div>
            )}

            {entry.error && (
                <p className={`text-xs ${entry.status === 'error' ? 'text-red-400' : 'text-amber-400'}`}>{entry.error}</p>
            )}

            {entry.filled && (
                <p role="status" className={`flex items-center gap-1.5 text-xs ${entry.filled.ok ? 'text-green-400' : 'text-amber-400'}`}>
                    <Wand2 className="w-3 h-3 shrink-0" /> {entry.filled.message}
                    {entry.items.length > 0 && (
                        <button onClick={() => setShowItems(v => !v)} className="text-foreground-muted underline underline-offset-2 hover:text-foreground">
                            {showItems ? 'Hide' : `Show ${entry.items.length}`}
                        </button>
                    )}
                </p>
            )}

            {entry.status === 'done' && entry.items.length > 0 && (showItems || !entry.filled) && (
                <div className="grid grid-cols-1 @xl:grid-cols-2 gap-3">
                    {groups.map(group => {
                        const items = entry.items.filter(i => i.type === group.type);
                        if (items.length === 0) return null;
                        return (
                            <div key={group.type} className="space-y-1.5">
                                <p className={`flex items-center gap-1 text-[10px] font-medium uppercase tracking-wider ${group.style.text}`}>
                                    <group.style.icon className="w-3 h-3" /> {group.style.plural}
                                </p>
                                {items.map(item => (
                                    <Draggable key={item.id} item={item}>
                                        <div className={`group flex items-start gap-2 p-2.5 rounded-lg border bg-background transition-colors cursor-grab ${group.style.border}`}>
                                            <p className="flex-1 text-sm text-foreground whitespace-pre-wrap">{item.text}</p>
                                            <div className="shrink-0 flex flex-col items-end gap-1">
                                                <UseButton item={item} target={target} onResult={r => showUseNote(item.id, r)} />
                                                {group.type === 'headline' && (
                                                    <span className={`text-[10px] ${item.text.length > 40 ? 'text-amber-400' : 'text-foreground-subtle'}`}>{item.text.length}</span>
                                                )}
                                            </div>
                                        </div>
                                        <UseNote note={useNote} id={item.id} />
                                    </Draggable>
                                ))}
                            </div>
                        );
                    })}
                </div>
            )}
        </div>
    );
}
