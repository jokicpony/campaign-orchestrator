/**
 * Every Gemini model the app uses, in one place. Swap a model here; nothing
 * else names a model id (prices live in usage.ts, keyed by these ids).
 *
 * - The copywriter writes with the model picked in Settings → Copywriter
 *   (`settings.copyModel`, team-wide). The browser sends only the choice's
 *   key ('hydrogen' | 'neon'); the server maps it to an id here.
 * - Context pages (links, landing pages, PDFs) are condensed once by
 *   PAGE_MODEL, a small cheap model.
 * - If a model is missing for the key (retired ids 404), the copy route tries
 *   the other choice, then FALLBACK_MODEL. Settings shows which ones the key
 *   can use.
 *
 * Gemini 3+ ignores temperature; steer with words. Output tokens (billed)
 * include thinking. Safe to import in the browser: no env, no secrets.
 */

export const COPY_MODELS = {
    hydrogen: { id: 'gemini-4-hydrogen', label: 'Hydrogen', hint: 'Fast and cheaper' },
    neon: { id: 'gemini-4-neon', label: 'Neon', hint: 'Stronger, about twice the price' },
} as const;

export type CopyModelKey = keyof typeof COPY_MODELS;
export const COPY_MODEL_KEYS = Object.keys(COPY_MODELS) as CopyModelKey[];
export const DEFAULT_COPY_MODEL: CopyModelKey = 'hydrogen';

/** Last resort when neither copy model is available to the key. */
export const FALLBACK_MODEL = 'gemini-3.8-flash';

/** Condenses each linked page or PDF into a context sheet. */
export const PAGE_MODEL = 'gemini-3.5-flash-lite';

export function isCopyModelKey(value: unknown): value is CopyModelKey {
    return typeof value === 'string' && value in COPY_MODELS;
}

/** The team's choice, or the default for a missing or retired choice. */
export function copyModelKey(value: unknown): CopyModelKey {
    return isCopyModelKey(value) ? value : DEFAULT_COPY_MODEL;
}

/** Model ids to try for a write, in order: the choice, the other choice, the fallback. */
export function copyModelAttempts(choice: CopyModelKey): string[] {
    const ids = [COPY_MODELS[choice].id, ...COPY_MODEL_KEYS.filter(k => k !== choice).map(k => COPY_MODELS[k].id), FALLBACK_MODEL];
    return [...new Set(ids)];
}

/**
 * Ask thinking models to think briefly: copy needs little of it, and it's
 * faster. The page model gets no thinking option (a summary doesn't need it,
 * and Flash-Lite's levels aren't documented).
 */
export function thinkingOptionsFor(modelId: string) {
    return modelId !== PAGE_MODEL && /^gemini-(3|4)/.test(modelId)
        ? { google: { thinkingConfig: { thinkingLevel: 'low' as const } } }
        : undefined;
}
