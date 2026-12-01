import { NextRequest, NextResponse } from 'next/server';
import { exchangeForLongLivedToken, getUserInfo, getAdAccounts, getPages } from '@/lib/meta/client';
import { GRAPH_API_BASE } from '@/lib/meta/constants';
import { setMetaConnectionMetadata, setMetaToken } from '@/lib/server/metaTokenStore';
import { readOAuthState } from '@/lib/server/oauthState';
import { logger, serializeError } from '@/lib/logger';

const STATE_COOKIE = 'meta_oauth_state';
// Set by builds before Nov 2026; cleared on the way out, never read.
const LEGACY_UID_COOKIE = 'meta_oauth_uid';

function appOrigin(request: NextRequest): string {
    const configured = process.env.META_REDIRECT_URI || process.env.NEXT_PUBLIC_APP_URL;
    if (configured) {
        try { return new URL(configured).origin; } catch { /* fall back to request */ }
    }
    return new URL(request.url).origin;
}

/** Redirect back to the app with an error message and clear the state cookie. */
function errorRedirect(request: NextRequest, message: string): NextResponse {
    const response = NextResponse.redirect(
        new URL(`/?meta_error=${encodeURIComponent(message)}`, appOrigin(request))
    );
    response.cookies.delete(STATE_COOKIE);
    response.cookies.delete(LEGACY_UID_COOKIE);
    return response;
}

/**
 * Handles Meta OAuth callback
 *
 * 1. Validates the CSRF state against the cookie set when the flow started
 * 2. Exchanges auth code for short-lived token (POST form body)
 * 3. Exchanges short-lived for long-lived token
 * 4. Fetches user info, ad accounts, and Pages
 * 5. Writes the secret token to `serverSecrets/{uid}` and non-secret metadata
 *    to `users/{uid}/integrations/meta` directly from the server, then
 *    redirects cleanly to `/?meta_connected=true`.
 */
export async function GET(request: NextRequest) {
    const searchParams = request.nextUrl.searchParams;
    const code = searchParams.get('code');
    const error = searchParams.get('error');
    const errorDescription = searchParams.get('error_description');

    // Handle OAuth errors without reflecting arbitrary external query text
    if (error) {
        logger.error('auth', 'Meta OAuth error', { error, errorDescription });
        const safeMessage = error === 'access_denied'
            ? 'Meta sign-in was cancelled.'
            : 'Meta sign-in failed. Please try connecting again.';
        return errorRedirect(request, safeMessage);
    }

    // CSRF check: state from Facebook must match the cookie we set
    const returnedState = searchParams.get('state');
    const expectedState = request.cookies.get(STATE_COOKIE)?.value;
    if (!returnedState || !expectedState || returnedState !== expectedState) {
        logger.error('auth', 'Meta OAuth state mismatch — possible CSRF', {
            hasReturnedState: !!returnedState,
            hasCookie: !!expectedState,
        });
        return errorRedirect(request, 'Sign-in session expired or invalid. Please try connecting again.');
    }

    if (!code) {
        return errorRedirect(request, 'No authorization code received');
    }

    const appId = process.env.NEXT_PUBLIC_META_APP_ID;
    const appSecret = process.env.META_APP_SECRET;
    const redirectUri = process.env.META_REDIRECT_URI ||
        `${process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000'}/api/auth/meta/callback`;

    if (!appId || !appSecret) {
        logger.error('auth', 'Meta credentials not configured');
        return errorRedirect(request, 'Server configuration error');
    }

    // The uid comes from the signed state the server made when the signed-in
    // user started the flow, never from a cookie the browser could set.
    const uid = readOAuthState(returnedState, appSecret);
    if (!uid) {
        logger.error('auth', 'Meta OAuth state signature invalid or expired');
        return errorRedirect(request, 'Sign-in session expired. Please try connecting again.');
    }

    try {
        // Step 1: Exchange code for short-lived token (POST form body so
        // client_secret never appears in a URL string)
        const tokenResponse = await fetch(`${GRAPH_API_BASE}/oauth/access_token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                client_id: appId,
                client_secret: appSecret,
                redirect_uri: redirectUri,
                code,
            }),
            signal: AbortSignal.timeout(20_000),
        });
        const tokenData = await tokenResponse.json().catch(() => ({}));

        if (!tokenResponse.ok || tokenData.error) {
            logger.error('auth', 'Token exchange error', { status: tokenResponse.status, error: tokenData.error });
            throw new Error(tokenData.error?.message || 'Failed to exchange token');
        }

        const shortLivedToken = tokenData.access_token;

        // Step 2: Exchange for long-lived token
        const longLivedTokenData = await exchangeForLongLivedToken(
            shortLivedToken,
            appId,
            appSecret
        );

        const accessToken = longLivedTokenData.access_token;
        // Long-lived tokens typically last ~60 days
        const expiresIn = longLivedTokenData.expires_in || 60 * 24 * 60 * 60; // 60 days default
        const expiresAt = new Date(Date.now() + expiresIn * 1000);

        // Step 3: Get user info
        const userInfo = await getUserInfo(accessToken);

        // Step 4: Get ad accounts
        const adAccounts = await getAdAccounts(accessToken);

        // Step 5: Get Facebook Pages (for ad publishing). Each Page carries its
        // own linked IG account ID, which is what instagram_user_id expects —
        // keep them per-Page so multi-brand users publish under the right account.
        const pages = await getPages(accessToken);
        const selectedAdAccountId = adAccounts.length > 0 ? adAccounts[0].id : null;

        // Store the long-lived token server-side — it is never sent to the
        // browser, never written to a client-readable doc, never in a request body.
        await setMetaToken(uid, accessToken, expiresAt.toISOString());

        // Write non-secret connection metadata directly from the server so the
        // browser never trusts an unsigned URL fragment for Firestore writes.
        await setMetaConnectionMetadata(uid, {
            tokenExpiresAt: expiresAt.toISOString(),
            userId: userInfo.id,
            userName: userInfo.name,
            adAccounts,
            selectedAdAccountId,
            pages,
            selectedPageId: pages.length > 0 ? pages[0].id : null,
            connectedAt: new Date().toISOString(),
        });

        const response = NextResponse.redirect(
            new URL('/?meta_connected=true', appOrigin(request))
        );
        response.cookies.delete(STATE_COOKIE);
        response.cookies.delete(LEGACY_UID_COOKIE);
        return response;

    } catch (error) {
        // Log the detail (may include Firestore/STS internals); show the user a
        // generic message rather than reflecting raw error text into the URL.
        logger.error('auth', 'Meta OAuth callback error', { error: serializeError(error) });
        return errorRedirect(request, 'Something went wrong connecting Meta. Please try again.');
    }
}
