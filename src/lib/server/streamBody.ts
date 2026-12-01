/**
 * Streaming byte-capped response reader and raster image helpers shared by
 * media/thumbnail routes so chunked responses without Content-Length can't
 * exhaust serverless memory and SVG/XML payloads never reach sharp.
 */

/**
 * Read a fetch Response into a Buffer while enforcing `maxBytes` incrementally.
 * Returns `null` if the declared or streamed length exceeds `maxBytes`.
 */
export async function readResponseBytes(response: Response, maxBytes: number): Promise<Buffer | null> {
    const declared = Number(response.headers.get('content-length') || 0);
    if (Number.isFinite(declared) && declared > maxBytes) {
        await response.body?.cancel().catch(() => {});
        return null;
    }

    const body = response.body;
    if (!body) {
        const buf = Buffer.from(await response.arrayBuffer());
        return buf.byteLength <= maxBytes ? buf : null;
    }

    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;
            total += value.byteLength;
            if (total > maxBytes) {
                await reader.cancel().catch(() => {});
                return null;
            }
            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }
    return Buffer.concat(chunks, total);
}

/** Allowed Google-served thumbnail hosts for SSRF-safe fetching. */
export function isAllowedGoogleThumbUrl(u: URL): boolean {
    return u.protocol === 'https:' && (
        /^lh\d+\.googleusercontent\.com$/.test(u.hostname) ||
        u.hostname === 'drive.google.com'
    );
}

/**
 * Fetch a Google thumbnail URL following redirects manually so every hop stays
 * on an allowed Google thumbnail host.
 */
export async function fetchGoogleThumb(
    initialUrl: string,
    opts: { maxRedirects?: number; timeoutMs?: number } = {},
): Promise<{ response: Response } | { error: string; status: number }> {
    const maxRedirects = opts.maxRedirects ?? 3;
    const timeoutMs = opts.timeoutMs ?? 15_000;
    let parsed: URL;
    try {
        parsed = new URL(initialUrl);
    } catch {
        return { error: 'Invalid url', status: 400 };
    }
    if (!isAllowedGoogleThumbUrl(parsed)) {
        return { error: 'URL host not allowed', status: 400 };
    }

    let target = parsed.toString();
    for (let hop = 0; hop <= maxRedirects; hop++) {
        const r = await fetch(target, {
            redirect: 'manual',
            signal: AbortSignal.timeout(timeoutMs),
        });
        if (r.status >= 300 && r.status < 400) {
            const location = r.headers.get('location');
            await r.body?.cancel().catch(() => {});
            if (!location) return { error: 'Invalid redirect target', status: 400 };
            let next: URL;
            try {
                next = new URL(location, target);
            } catch {
                return { error: 'Invalid redirect target', status: 400 };
            }
            if (!isAllowedGoogleThumbUrl(next)) {
                return { error: 'Redirect to a disallowed host', status: 400 };
            }
            target = next.toString();
            continue;
        }
        return { response: r };
    }
    return { error: 'Too many redirects', status: 502 };
}

/**
 * Raster magic-byte allowlist (JPEG, PNG, GIF, WebP, AVIF/HEIF).
 * Rejects SVG/XML (including UTF-16 BOM variants), HTML, gzip, and arbitrary
 * non-image bytes before handing buffers to sharp.
 */
export function isRasterImageBuffer(buf: Buffer): boolean {
    if (buf.length < 12) return false;
    // JPEG: FF D8 FF
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
        buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
        && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
    ) return true;
    // GIF87a / GIF89a
    if (
        buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38
        && (buf[4] === 0x37 || buf[4] === 0x39) && buf[5] === 0x61
    ) return true;
    // WebP: RIFF....WEBP
    if (
        buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
        && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
    ) return true;
    // AVIF / HEIF ISO BMFF: ....ftyp(avif|avis|heic|heix|hevc|hevx|mif1|msf1)
    if (buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70) {
        const brand = buf.subarray(8, 12).toString('ascii');
        if (/^(avif|avis|heic|heix|hevc|hevx|mif1|msf1)$/.test(brand)) return true;
    }
    return false;
}
