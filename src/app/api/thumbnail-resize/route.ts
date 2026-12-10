import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/server/verifyAuth';
import { isDriveFileId } from '@/lib/server/ids';
import { fetchGoogleThumb, isRasterImageBuffer, readResponseBytes } from '@/lib/server/streamBody';
import { logger, serializeError } from '@/lib/logger';
import sharp from 'sharp';

sharp.concurrency(1);
sharp.cache(false);

export const maxDuration = 60;

const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
const TARGET_SIZE = 800; // px on longest edge
const JPEG_QUALITY = 80;
const MAX_SOURCE_BYTES = 15 * 1024 * 1024; // reject sources larger than 15 MB
const MAX_VIDEO_THUMB_BYTES = 10 * 1024 * 1024; // video thumbnails are small rasters
const MAX_INPUT_PIXELS = 25_000_000; // sharp decompression-bomb guard (~25 MP, ~100 MB decoded)

/**
 * POST /api/thumbnail-resize
 *
 * Downloads an asset from Google Drive and returns a resized JPEG thumbnail.
 * - Images: downloaded at full res, resized to 800px on longest edge, JPEG 80%
 * - Videos: uses Drive's thumbnail API at 800px (no ffmpeg needed)
 *
 * Body: { driveFileId, driveAccessToken, assetType: 'image' | 'video' }
 * Returns: JPEG image blob (image/jpeg)
 */
export async function POST(request: NextRequest) {
    const authed = await requireAuth(request);
    if (authed instanceof NextResponse) return authed;

    try {
        const body = await request.json().catch(() => null);
        const driveFileId = typeof body?.driveFileId === 'string' ? body.driveFileId : '';
        const driveAccessToken = typeof body?.driveAccessToken === 'string' ? body.driveAccessToken : '';
        const assetType = body?.assetType;

        if (!driveFileId || !driveAccessToken) {
            return NextResponse.json(
                { error: 'driveFileId and driveAccessToken are required' },
                { status: 400 }
            );
        }
        if (!isDriveFileId(driveFileId)) {
            return NextResponse.json({ error: 'Invalid driveFileId' }, { status: 400 });
        }

        let imageBuffer: Buffer;

        if (assetType === 'video') {
            // For videos, get the thumbnail URL from Drive API metadata
            const metaResponse = await fetch(
                `${DRIVE_API_BASE}/files/${driveFileId}?fields=thumbnailLink&supportsAllDrives=true`,
                {
                    headers: { Authorization: `Bearer ${driveAccessToken}` },
                    signal: AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]),
                }
            );

            if (!metaResponse.ok) {
                return NextResponse.json(
                    { error: `Failed to get video metadata: ${metaResponse.status}` },
                    { status: 500 }
                );
            }

            const meta = await metaResponse.json().catch(() => null);
            if (!meta?.thumbnailLink || typeof meta.thumbnailLink !== 'string') {
                return NextResponse.json(
                    { error: 'No thumbnail available for this video' },
                    { status: 404 }
                );
            }

            // Drive thumbnails end with =s220 by default — replace with higher res
            const highResUrl = meta.thumbnailLink.replace(/=s\d+$/, `=s${TARGET_SIZE}`);
            const fetched = await fetchGoogleThumb(highResUrl);
            if ('error' in fetched) {
                return NextResponse.json({ error: fetched.error }, { status: fetched.status });
            }
            const { response: thumbResponse } = fetched;

            if (!thumbResponse.ok) {
                await thumbResponse.body?.cancel().catch(() => {});
                return NextResponse.json(
                    { error: `Failed to fetch video thumbnail: ${thumbResponse.status}` },
                    { status: 500 }
                );
            }

            const read = await readResponseBytes(thumbResponse, MAX_VIDEO_THUMB_BYTES);
            if (!read) {
                return NextResponse.json({ error: 'Video thumbnail too large' }, { status: 413 });
            }
            imageBuffer = read;
        } else {
            // For images, download the full file from Drive
            const driveResponse = await fetch(
                `${DRIVE_API_BASE}/files/${driveFileId}?alt=media&supportsAllDrives=true`,
                {
                    headers: { Authorization: `Bearer ${driveAccessToken}` },
                    signal: AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]),
                }
            );

            if (!driveResponse.ok) {
                await driveResponse.body?.cancel().catch(() => {});
                return NextResponse.json(
                    { error: `Failed to download from Drive: ${driveResponse.status}` },
                    { status: driveResponse.status }
                );
            }

            const read = await readResponseBytes(driveResponse, MAX_SOURCE_BYTES);
            if (!read) {
                return NextResponse.json({ error: 'Source image too large' }, { status: 413 });
            }
            imageBuffer = read;
        }

        // Only pass verified raster formats to sharp (blocks SVG/XML including
        // UTF-16 BOM variants and non-image bytes).
        if (!isRasterImageBuffer(imageBuffer)) {
            return NextResponse.json({ error: 'Only raster images (JPEG, PNG, GIF, WebP, AVIF/HEIF) are supported' }, { status: 415 });
        }

        // Resize with sharp — fit within TARGET_SIZE on longest edge
        // .rotate() with no angle applies the EXIF orientation, so phone
        // photos aren't sideways (the output JPEG drops the EXIF tag).
        const resized = await sharp(imageBuffer, { limitInputPixels: MAX_INPUT_PIXELS })
            .rotate()
            .resize(TARGET_SIZE, TARGET_SIZE, {
                fit: 'inside',         // Maintain aspect ratio, fit within bounds
                withoutEnlargement: true, // Don't upscale small images
            })
            .jpeg({ quality: JPEG_QUALITY })
            .toBuffer();

        // Return the resized JPEG as a binary response
        return new NextResponse(new Uint8Array(resized), {
            status: 200,
            headers: {
                'Content-Type': 'image/jpeg',
                'Content-Length': resized.length.toString(),
            },
        });

    } catch (error) {
        logger.error('thumbnail', 'Resize error', { error: serializeError(error) });
        return NextResponse.json(
            { error: 'Failed to resize thumbnail' },
            { status: 500 }
        );
    }
}
