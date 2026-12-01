/**
 * Build the copywriter's view of a row, and place chosen copy into it.
 * Types-only imports so the offline tests can load this file.
 */
import type { AdRow, SlotItem } from '../../types';
import type { CopyContextPage, CopyRowContext, CopyWinner, TeamPick } from '../../types/copywriter';

/** Same page whatever the tracking params or trailing slash. */
export function normalizePageUrl(raw: string): string {
    try {
        const url = new URL(raw.trim());
        url.hash = '';
        for (const key of [...url.searchParams.keys()]) {
            if (/^(utm_|fbclid$|gclid$)/i.test(key)) url.searchParams.delete(key);
        }
        if (url.pathname.length > 1 && url.pathname.endsWith('/')) url.pathname = url.pathname.slice(0, -1);
        return url.toString();
    } catch {
        return raw.trim();
    }
}

export function rowLabel(row: AdRow, index: number): string {
    return `${String(index + 1).padStart(2, '0')} · ${row.angleName?.trim() || 'Untitled'}`.slice(0, 200);
}

/** The slots of `type` that this row actually publishes. */
export function usableSlots(row: AdRow, type: 'headline' | 'primary_text'): (SlotItem | null)[] {
    const slots = type === 'headline' ? row.slots.headlines : row.slots.primaryTexts;
    if (row.adType !== 'carousel') return slots;
    if (type === 'primary_text') return slots.slice(0, 1);
    return slots.slice(0, Math.max(2, Math.min(row.assets?.length ?? slots.length, slots.length, 10)));
}

function slotText(slot: SlotItem): string {
    return (slot.isCustomized ? (slot.localText ?? '') : slot.masterItem.text).trim();
}

export function rowContextFor(row: AdRow, index: number, pages: CopyContextPage[]): CopyRowContext {
    const winners: CopyRowContext['winners'] = [];
    const existing: CopyRowContext['existing'] = [];
    const collect = (slots: (SlotItem | null)[], type: 'headline' | 'primary_text') => {
        for (const slot of slots) {
            if (!slot) continue;
            const text = slotText(slot);
            if (!text) continue;
            // Locally edited historical copy no longer matches the original metrics
            if (slot.masterItem.source === 'historical' && !slot.isCustomized) {
                winners.push({ type, text, spend: slot.masterItem.metrics?.spend, ctr: slot.masterItem.metrics?.ctr });
            } else {
                existing.push({ type, text });
            }
        }
    };
    collect(usableSlots(row, 'headline'), 'headline');
    collect(usableSlots(row, 'primary_text'), 'primary_text');

    const url = row.slots.destinationUrl?.trim().slice(0, 2048) || null;
    const page = url ? pages.find(p => p.text && normalizePageUrl(p.url) === normalizePageUrl(url)) : undefined;

    return {
        label: rowLabel(row, index),
        adType: row.adType,
        cardCount: row.adType === 'carousel' ? Math.min(row.assets.length, 10) : undefined,
        callToAction: row.callToAction,
        destinationUrl: url,
        creativeNote: row.creativeNote?.trim().slice(0, 500) || undefined,
        winners,
        existing,
        destinationPage: page ? { title: page.title, text: page.text } : undefined,
    };
}

/** Team picks sent per type with each ask. */
export const MAX_TEAM_PICKS = 8;

/** Same copy whatever the case, spacing or end punctuation. */
export function copyKey(text: string): string {
    return text.toLowerCase().replace(/\s+/g, ' ').replace(/[.!?,]+$/, '').trim();
}

function timeOf(value: unknown): number {
    const t = value instanceof Date ? value.getTime() : typeof value === 'string' ? Date.parse(value) : NaN;
    return Number.isFinite(t) ? t : 0;
}

/**
 * Copy the team chose for the campaign's other ads, as a taste signal for the
 * copywriter: one line per distinct text, most-used first, then newest, up
 * to MAX_TEAM_PICKS of each type. Leaves out the target ad's own copy (sent
 * as "already in this ad") and top performers (already in the context).
 */
export function teamPicks(rows: AdRow[], targetIndex: number, topCopy: CopyWinner[] = [], max = MAX_TEAM_PICKS): TeamPick[] {
    const target = rows[targetIndex];
    const skip = new Set<string>();
    for (const w of topCopy) skip.add(`${w.type}::${copyKey(w.text)}`);
    if (target) {
        for (const slot of usableSlots(target, 'headline')) if (slot) skip.add(`headline::${copyKey(slotText(slot))}`);
        for (const slot of usableSlots(target, 'primary_text')) if (slot) skip.add(`primary_text::${copyKey(slotText(slot))}`);
    }
    const picks = new Map<string, TeamPick & { newest: number }>();
    rows.forEach((row, i) => {
        if (i === targetIndex) return;
        const seenInRow = new Set<string>();
        const collect = (slots: (SlotItem | null)[], type: TeamPick['type']) => {
            for (const slot of slots) {
                if (!slot || (slot.masterItem.source === 'historical' && !slot.isCustomized)) continue;
                const text = slotText(slot);
                const key = `${type}::${copyKey(text)}`;
                if (!text || skip.has(key) || seenInRow.has(key)) continue;
                seenInRow.add(key);
                const when = timeOf(slot.masterItem.createdAt);
                const pick = picks.get(key);
                if (pick) { pick.ads += 1; pick.newest = Math.max(pick.newest, when); }
                else picks.set(key, { type, text, ads: 1, newest: when });
            }
        };
        collect(usableSlots(row, 'headline'), 'headline');
        collect(usableSlots(row, 'primary_text'), 'primary_text');
    });
    const ranked = [...picks.values()].sort((a, b) => b.ads - a.ads || b.newest - a.newest);
    const out: TeamPick[] = [];
    for (const type of ['headline', 'primary_text'] as const) {
        for (const p of ranked.filter(r => r.type === type).slice(0, max)) out.push({ type: p.type, text: p.text, ads: p.ads });
    }
    return out;
}

export type PlaceResult =
    | { ok: true; slotIndex: number }
    | { ok: false; reason: 'duplicate' | 'full' };

/**
 * Where copy of this type would go in the row: the first empty slot that
 * publishes. Carousels publish only Primary Text 1, so that's the only
 * primary-text slot offered. Never overwrites a filled slot.
 */
export function findSlotFor(row: AdRow, type: 'headline' | 'primary_text', text: string): PlaceResult {
    const slots = usableSlots(row, type);
    const norm = (t: string) => t.trim().toLowerCase().replace(/\s+/g, ' ');
    if (slots.some(s => s && norm(slotText(s)) === norm(text))) return { ok: false, reason: 'duplicate' };
    const slotIndex = slots.findIndex(s => !s || !slotText(s));
    return slotIndex === -1 ? { ok: false, reason: 'full' } : { ok: true, slotIndex };
}
