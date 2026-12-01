import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * The Meta OAuth `state`, signed so the callback can trust the uid in it.
 *
 * The callback runs with no Firebase sign-in (Facebook redirects the browser
 * to it), so it can't take the uid from a cookie: anyone can set their own
 * cookies, and a plain uid cookie would let them store their Meta token under
 * a teammate's uid. The state carries `nonce.uid.issuedAt` plus an HMAC keyed
 * with the Meta app secret, which only the server holds.
 *
 * Kept free of Next imports so the offline tests can load it.
 */

export const OAUTH_STATE_MAX_AGE_MS = 10 * 60 * 1000;

function sign(body: string, secret: string): string {
    return createHmac('sha256', secret).update(body).digest('base64url');
}

export function makeOAuthState(uid: string, secret: string, now = Date.now()): string {
    const body = `${randomBytes(16).toString('hex')}.${Buffer.from(uid).toString('base64url')}.${now}`;
    return `${body}.${sign(body, secret)}`;
}

/** The uid the state was made for, or null if it's forged, malformed or stale. */
export function readOAuthState(state: string, secret: string, now = Date.now()): string | null {
    const parts = state.split('.');
    if (parts.length !== 4) return null;
    const [nonce, uidPart, issuedAt, mac] = parts;
    const expected = Buffer.from(sign(`${nonce}.${uidPart}.${issuedAt}`, secret));
    const given = Buffer.from(mac);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    const age = now - Number(issuedAt);
    if (!Number.isFinite(age) || age < 0 || age > OAUTH_STATE_MAX_AGE_MS) return null;
    const uid = Buffer.from(uidPart, 'base64url').toString();
    return uid || null;
}
