'use client';

/**
 * Shared consumer for the Meta OAuth callback redirect.
 *
 * The callback route writes the token to `serverSecrets/{uid}` and the
 * non-secret connection metadata to `users/{uid}/integrations/meta` directly
 * on the server, then redirects to `/?meta_connected=true` (or `/?meta_error=<msg>`).
 * This helper parses the query param, scrubs the URL, and memoizes the result.
 */

export interface MetaCallbackResult {
    connected?: boolean;
    error?: string;
}

let consumed: MetaCallbackResult | null = null;

export function consumeMetaCallback(): MetaCallbackResult | null {
    if (typeof window === 'undefined') return null;
    if (consumed) return consumed;

    const params = new URLSearchParams(window.location.search);
    const metaConnected = params.get('meta_connected');
    const metaError = params.get('meta_error');

    if (!metaConnected && !metaError) return null;

    // Scrub query (and any stray hash) so status flags don't linger in history
    window.history.replaceState({}, '', window.location.pathname);

    if (metaError) {
        consumed = { error: metaError };
        return consumed;
    }

    if (metaConnected) {
        consumed = { connected: true };
        return consumed;
    }

    return null;
}
