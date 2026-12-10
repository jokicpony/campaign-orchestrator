import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/server/verifyAuth';
import { logger, serializeError } from '@/lib/logger';
import { fetchGoogleThumb, readResponseBytes } from '@/lib/server/streamBody';

// Keep base64 JSON response safely under Vercel's 4.5 MB payload limit (~4.0 MB at 3 MB raw)
const MAX_BYTES = 3 * 1024 * 1024; // 3 MB

/**
 * POST /api/thumbnail
 *
 * Fetches a thumbnail from an allowed Google thumbnail URL and returns it as
 * a base64 data URL. Follows redirects manually so every hop stays on an
 * allowed Google host and caps bytes incrementally while streaming.
 */
export async function POST(request: NextRequest) {
    const authed = await requireAuth(request);
    if (authed instanceof NextResponse) return authed;

    try {
        const body = await request.json().catch(() => null);
        const url = typeof body?.url === 'string' ? body.url : '';

        if (!url) {
            return NextResponse.json({ error: 'Missing url parameter' }, { status: 400 });
        }

        const fetched = await fetchGoogleThumb(url);
        if ('error' in fetched) {
            return NextResponse.json({ error: fetched.error }, { status: fetched.status });
        }
        const { response } = fetched;

        if (!response.ok) {
            await response.body?.cancel().catch(() => {});
            return NextResponse.json(
                { error: `Failed to fetch: ${response.status}` },
                { status: response.status }
            );
        }

        // Only raster images become data URLs — fail closed when Content-Type is absent.
        const rawContentType = response.headers.get('content-type') || '';
        const contentType = rawContentType.split(';')[0].trim().toLowerCase();
        if (!/^image\/(jpeg|png|gif|webp)$/.test(contentType)) {
            await response.body?.cancel().catch(() => {});
            return NextResponse.json({ error: 'Not an image' }, { status: 415 });
        }

        const buffer = await readResponseBytes(response, MAX_BYTES);
        if (!buffer) {
            return NextResponse.json({ error: 'Thumbnail too large' }, { status: 413 });
        }

        const base64 = buffer.toString('base64');
        const dataUrl = `data:${contentType};base64,${base64}`;

        return NextResponse.json({ data: dataUrl });

    } catch (error) {
        logger.error('thumbnail', 'Proxy error', { error: serializeError(error) });
        return NextResponse.json(
            { error: 'Internal server error' },
            { status: 500 }
        );
    }
}
