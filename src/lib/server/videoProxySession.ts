import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Signed session cookie for `/api/video-proxy`.
 *
 * `<video src>` cannot attach an `Authorization: Bearer` header, so the browser
 * calls `POST /api/video-proxy/session` (authenticated via `requireAuth`) to
 * mint an HttpOnly, SameSite=Strict cookie scoped to `/api/video-proxy`. That
 * way `/api/video-proxy` only serves authorized team members instead of acting
 * as an open Google Drive proxy for any external caller with their own token.
 */

export const VIDEO_PROXY_SESSION_COOKIE = 'mco_video_session';
export const VIDEO_PROXY_SESSION_TTL_SECONDS = 65 * 60; // slightly past the 55-min Drive token

function signingSecret(): string | null {
    const configured =
        process.env.VIDEO_PROXY_SECRET
        || process.env.META_APP_SECRET
        || process.env.GEMINI_API_KEY
        || process.env.TRANSCODE_API_KEY;
    if (configured) return configured;
    // Allow local dev without server secrets; fail closed in production.
    if (process.env.NODE_ENV !== 'production') return 'dev-video-proxy-session-secret';
    return null;
}

function sign(body: string, secret: string): string {
    return createHmac('sha256', `video-proxy:${secret}`).update(body).digest('base64url');
}

export function makeVideoProxySession(uid: string, now = Date.now()): string | null {
    const secret = signingSecret();
    if (!secret || !uid) return null;
    const exp = now + VIDEO_PROXY_SESSION_TTL_SECONDS * 1000;
    const body = `${Buffer.from(uid).toString('base64url')}.${exp}`;
    return `${body}.${sign(body, secret)}`;
}

export function verifyVideoProxySession(token: string | undefined, now = Date.now()): string | null {
    const secret = signingSecret();
    if (!secret || !token) return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [uidPart, expPart, mac] = parts;
    const expected = Buffer.from(sign(`${uidPart}.${expPart}`, secret));
    const given = Buffer.from(mac);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    const exp = Number(expPart);
    if (!Number.isFinite(exp) || exp < now) return null;
    const uid = Buffer.from(uidPart, 'base64url').toString();
    return uid || null;
}
