import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/server/verifyAuth';
import {
    makeVideoProxySession,
    VIDEO_PROXY_SESSION_COOKIE,
    VIDEO_PROXY_SESSION_TTL_SECONDS,
} from '@/lib/server/videoProxySession';

/**
 * POST /api/video-proxy/session — mints an HttpOnly, SameSite=Strict cookie
 * scoped to `/api/video-proxy` for an authorized team member so `<video src>`
 * playback is gated on team membership.
 *
 * DELETE /api/video-proxy/session — clears the session cookie on sign-out.
 */
function isHttpsRequest(request: NextRequest): boolean {
    const proto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
    return proto === 'https' || request.nextUrl.protocol === 'https:';
}

export async function POST(request: NextRequest) {
    const authed = await requireAuth(request);
    if (authed instanceof NextResponse) return authed;

    const session = makeVideoProxySession(authed.uid);
    if (!session) {
        return NextResponse.json({ error: 'Video proxy session unavailable' }, { status: 503 });
    }

    const response = NextResponse.json({ ok: true });
    response.cookies.set(VIDEO_PROXY_SESSION_COOKIE, session, {
        httpOnly: true,
        sameSite: 'strict',
        secure: isHttpsRequest(request),
        path: '/api/video-proxy',
        maxAge: VIDEO_PROXY_SESSION_TTL_SECONDS,
    });
    return response;
}

export async function DELETE(request: NextRequest) {
    const response = NextResponse.json({ ok: true });
    response.cookies.set(VIDEO_PROXY_SESSION_COOKIE, '', {
        httpOnly: true,
        sameSite: 'strict',
        secure: isHttpsRequest(request),
        path: '/api/video-proxy',
        maxAge: 0,
    });
    return response;
}
