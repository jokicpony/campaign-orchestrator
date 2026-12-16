/**
 * Shape checks for ids the browser sends that the server pastes into a Graph
 * or Drive URL path. A crafted id containing `/`, `?` or `&` could otherwise
 * point a server call (made with the user's server-held Meta token) at a
 * different endpoint. Kept free of runtime imports so the offline tests can
 * load it.
 */

// Ad accounts are `act_<digits>`; campaigns, ad sets, videos and Pages are digits.
const META_ID = /^(act_)?\d{1,30}$/;
// Drive file ids are URL-safe base64-ish strings.
const DRIVE_FILE_ID = /^[A-Za-z0-9_-]{1,200}$/;

export function isMetaId(value: unknown): value is string {
    return typeof value === 'string' && META_ID.test(value);
}

export function isDriveFileId(value: unknown): value is string {
    return typeof value === 'string' && DRIVE_FILE_ID.test(value);
}

/**
 * Video thumbnails the wizard already read from Meta (`video-ready`), sent
 * back with the publish request so the route doesn't read each video again.
 * Only https URLs on Meta's CDN (`*.fbcdn.net`) for valid video ids are kept;
 * anything else is dropped and the route checks that video itself.
 */
export function pickMetaThumbnails(value: unknown): Map<string, string> {
    const picked = new Map<string, string>();
    if (!value || typeof value !== 'object' || Array.isArray(value)) return picked;
    for (const [videoId, url] of Object.entries(value as Record<string, unknown>)) {
        if (!isMetaId(videoId) || videoId.startsWith('act_') || typeof url !== 'string' || url.length > 2000) continue;
        let parsed: URL;
        try {
            parsed = new URL(url);
        } catch {
            continue;
        }
        const host = parsed.hostname.toLowerCase();
        if (parsed.protocol === 'https:' && !parsed.username && !parsed.password && !parsed.port
            && (host === 'fbcdn.net' || host.endsWith('.fbcdn.net'))) {
            picked.set(videoId, url);
        }
    }
    return picked;
}
