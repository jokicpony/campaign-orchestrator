/**
 * Offline checks for security primitives: videoProxySession HMAC cookies,
 * safeHttpUrl, streaming byte-cap reader, Google thumbnail URL allowlist,
 * and raster image magic-byte validation.
 * Run: node --experimental-strip-types --no-warnings scripts/test-security-primitives.mts
 */
import assert from 'node:assert/strict';
import {
    makeVideoProxySession,
    verifyVideoProxySession,
    VIDEO_PROXY_SESSION_TTL_SECONDS,
} from '../src/lib/server/videoProxySession.ts';
import { safeHttpUrl } from '../src/lib/url.ts';
import {
    isAllowedGoogleThumbUrl,
    isRasterImageBuffer,
    readResponseBytes,
} from '../src/lib/server/streamBody.ts';

// ─── Video proxy HMAC session cookie ────────────────────────────
process.env.VIDEO_PROXY_SECRET = 'test-secret-for-unit-suite';
const now = 1_700_000_000_000;
const token = makeVideoProxySession('uid_abc123', now);
assert.ok(token, 'session token should be minted');
assert.equal(verifyVideoProxySession(token!, now + 1000), 'uid_abc123');
// Expired
assert.equal(verifyVideoProxySession(token!, now + VIDEO_PROXY_SESSION_TTL_SECONDS * 1000 + 1), null);
// Tampered payload or signature
const parts = token!.split('.');
assert.equal(verifyVideoProxySession(`${parts[0]}.${Number(parts[1]) + 1}.${parts[2]}`, now), null);
assert.equal(verifyVideoProxySession(`${parts[0]}.${parts[1]}.tampered`, now), null);
assert.equal(verifyVideoProxySession(undefined, now), null);
assert.equal(makeVideoProxySession('', now), null);

// ─── safeHttpUrl ────────────────────────────────────────────────
assert.equal(safeHttpUrl('https://example.com/path?a=1'), 'https://example.com/path?a=1');
assert.equal(safeHttpUrl('  http://example.com  '), 'http://example.com/');
for (const bad of ['', '   ', 'javascript:alert(1)', 'data:text/html,<script>', 'vbscript:msgbox(1)', 'ftp://example.com', 'not-a-url', null, undefined]) {
    assert.equal(safeHttpUrl(bad), null, String(bad));
}

// ─── Google thumbnail host allowlist ────────────────────────────
assert.equal(isAllowedGoogleThumbUrl(new URL('https://lh3.googleusercontent.com/d/abc')), true);
assert.equal(isAllowedGoogleThumbUrl(new URL('https://drive.google.com/thumbnail?id=abc')), true);
for (const bad of [
    'http://lh3.googleusercontent.com/d/abc',
    'https://evil.googleusercontent.com.attacker.com/x',
    'https://drive.google.com.evil.com/x',
    'https://169.254.169.254/latest/meta-data',
    'https://example.com/img.png',
]) {
    assert.equal(isAllowedGoogleThumbUrl(new URL(bad)), false, bad);
}

// ─── Raster image magic-byte allowlist ──────────────────────────
assert.equal(isRasterImageBuffer(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01])), true); // JPEG
assert.equal(isRasterImageBuffer(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])), true); // PNG
assert.equal(isRasterImageBuffer(Buffer.from('GIF89a000000')), true); // GIF
assert.equal(isRasterImageBuffer(Buffer.from('RIFF1234WEBP')), true); // WebP
assert.equal(isRasterImageBuffer(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), false); // SVG rejected
assert.equal(isRasterImageBuffer(Buffer.from('<!doctype html><html></html>')), false); // HTML rejected
assert.equal(isRasterImageBuffer(Buffer.from([0x00, 0x01, 0x02])), false); // Too short

// ─── Streaming byte-capped reader ───────────────────────────────
const small = await readResponseBytes(new Response('hello world'), 64);
assert.equal(small?.toString(), 'hello world');

const declaredTooBig = await readResponseBytes(
    new Response('tiny', { headers: { 'content-length': '100' } }),
    50
);
assert.equal(declaredTooBig, null);

// Chunked response with no Content-Length exceeding cap must abort and return null
const stream = new ReadableStream({
    start(controller) {
        controller.enqueue(new Uint8Array(30));
        controller.enqueue(new Uint8Array(30));
        controller.close();
    },
});
const streamedTooBig = await readResponseBytes(new Response(stream), 50);
assert.equal(streamedTooBig, null);

console.log('security primitives: ok');
