import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/server/verifyAuth';
import { isDriveFileId, isMetaId } from '@/lib/server/ids';
import { requireMetaToken } from '@/lib/server/metaAuth';
import { readResponseBytes } from '@/lib/server/streamBody';
import { noteMetaUsage, noteMetaUsageReading, withMetaUsage } from '@/lib/server/metaUsage';
import { logger, serializeError, serializeMetaError } from '@/lib/logger';

import { GRAPH_API_BASE } from '@/lib/meta/constants';

const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';

// What this function will hold in memory. Meta takes images up to 30 MB;
// bigger videos go through the transcode function, which works from disk.
const MAX_IMAGE_BYTES = 30 * 1024 * 1024;
const MAX_DIRECT_VIDEO_BYTES = 200 * 1024 * 1024;
const MAX_DIRECT_VIDEO_WITH_TRANSCODER_BYTES = 60 * 1024 * 1024;
// The route has 300 s (maxDuration); stop waiting on the function a little
// before, so the person gets a real message instead of a cut-off request.
const TRANSCODE_WAIT_MS = 285_000;

// Downloading up to 50MB from Drive and re-uploading to Meta can outlast the
// plan-default function window on slow transfers.
// (Vercel: values above 60s require a Pro plan; lower if deploying on Hobby.)
export const maxDuration = 300;

/**
 * Server-side proxy to download from Google Drive and upload to Meta
 * This avoids CORS issues since it's a server-to-server transfer
 *
 * POST body: {
 *   googleAccessToken: string,  // Google OAuth token
 *   (Meta token: read server-side via requireMetaToken — never sent by the client)
 *   adAccountId: string,        // Meta ad account ID
 *   driveFileId: string,        // Google Drive file ID
 *   assetType: 'image' | 'video',
 *   fileName: string,
 * }
 */
export const POST = withMetaUsage(async (request: NextRequest) => {
    const authed = await requireAuth(request);
    if (authed instanceof NextResponse) return authed;

    try {
        const metaAccessToken = await requireMetaToken(authed.uid);
        if (metaAccessToken instanceof NextResponse) return metaAccessToken;

        const body = await request.json().catch(() => null);
        if (!body || typeof body !== 'object') {
            return NextResponse.json({ error: 'Invalid JSON request body' }, { status: 400 });
        }
        const googleAccessToken = typeof body.googleAccessToken === 'string' ? body.googleAccessToken : '';
        const adAccountId = typeof body.adAccountId === 'string' ? body.adAccountId : '';
        const driveFileId = typeof body.driveFileId === 'string' ? body.driveFileId : '';
        const assetType = body.assetType;
        const fileName = typeof body.fileName === 'string' ? body.fileName : undefined;

        if (!googleAccessToken || !adAccountId || !driveFileId || (assetType !== 'image' && assetType !== 'video')) {
            return NextResponse.json(
                { error: 'googleAccessToken, adAccountId, driveFileId, and assetType (image|video) are required' },
                { status: 400 }
            );
        }
        if (!isMetaId(adAccountId) || !isDriveFileId(driveFileId)) {
            return NextResponse.json({ error: 'Invalid adAccountId or driveFileId' }, { status: 400 });
        }

        // ── Transcode shortcut for large videos ──────────────────────────
        const transcodeFunctionUrl = process.env.VIDEO_TRANSCODE_FUNCTION_URL;
        const transcodeApiKey = process.env.TRANSCODE_API_KEY;
        const TRANSCODE_THRESHOLD = 50 * 1024 * 1024; // 50 MB

        if (assetType === 'video' && transcodeFunctionUrl) {
            const metadataRes = await fetch(
                `${DRIVE_API_BASE}/files/${driveFileId}?fields=size&supportsAllDrives=true`,
                {
                    headers: { Authorization: `Bearer ${googleAccessToken}` },
                    signal: AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]),
                },
            );

            if (!metadataRes.ok) {
                await metadataRes.body?.cancel().catch(() => {});
                logger.error('upload', 'Drive metadata check failed before video routing', {
                    driveFileId, status: metadataRes.status,
                });
                const status = [401, 403, 404].includes(metadataRes.status) ? metadataRes.status : 502;
                return NextResponse.json(
                    { error: `Failed to inspect Drive video metadata (${metadataRes.status})` },
                    { status },
                );
            }

            const metadata = await metadataRes.json().catch(() => null);
            const fileSize = parseInt(metadata?.size || '', 10);
            if (!Number.isFinite(fileSize) || fileSize < 0) {
                return NextResponse.json(
                    { error: 'Could not determine Drive video size before upload' },
                    { status: 502 },
                );
            }

            if (fileSize > TRANSCODE_THRESHOLD) {
                // Never send user tokens to the transcode function without a configured API key.
                if (!transcodeApiKey) {
                    logger.error('upload', 'VIDEO_TRANSCODE_FUNCTION_URL is set without TRANSCODE_API_KEY');
                    return NextResponse.json(
                        { error: 'Large-video transcoding is misconfigured on the server (missing TRANSCODE_API_KEY).' },
                        { status: 503 }
                    );
                }

                logger.info('upload', 'Large video: routing to transcode function (skipping local download)', {
                    driveFileId, fileName, fileSize,
                });

                let functionRes: Response;
                try {
                    functionRes = await fetch(transcodeFunctionUrl, {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            'x-api-key': transcodeApiKey,
                        },
                        body: JSON.stringify({
                            googleAccessToken, metaAccessToken, adAccountId, driveFileId, fileName,
                        }),
                        signal: AbortSignal.any([request.signal, AbortSignal.timeout(TRANSCODE_WAIT_MS)]),
                    });
                } catch (err) {
                    if ((err as Error)?.name !== 'TimeoutError') throw err;
                    logger.error('upload', 'Transcode function took too long', { driveFileId, fileSize });
                    return NextResponse.json(
                        { error: 'This video is taking longer than 5 minutes to convert. It may still reach Meta; check Ads Manager → Media before publishing it again, or export a smaller file.' },
                        { status: 504 }
                    );
                }

                const functionData = await functionRes.json().catch(() => ({
                    success: false,
                    error: `Transcode function answered ${functionRes.status}`,
                }));
                noteMetaUsageReading(functionData.metaUsage, 'transcode-upload', !functionRes.ok || !functionData.success);

                if (!functionRes.ok || !functionData.success) {
                    logger.error('upload', 'Transcode function error', {
                        error: functionData.error,
                        errorCode: functionData.errorCode,
                        details: functionData.details,
                        status: functionRes.status,
                    });
                    return NextResponse.json(
                        {
                            error: functionData.error || 'Video transcoding failed',
                            ...(functionData.errorCode !== undefined && { errorCode: functionData.errorCode }),
                            ...(functionData.details && { details: functionData.details }),
                        },
                        { status: functionRes.status || 500 }
                    );
                }

                logger.info('upload', 'Transcode + upload success', {
                    driveFileId, videoId: functionData.videoId,
                    originalSize: functionData.originalSize,
                    transcodedSize: functionData.transcodedSize,
                });

                return NextResponse.json({
                    success: true,
                    type: 'video',
                    videoId: functionData.videoId,
                    status: 'processing',
                });
            }
        }

        // Step 1: Download file from Google Drive (images + small videos)
        logger.info('upload', `Downloading ${assetType} from Drive`, { driveFileId });

        const driveResponse = await fetch(
            `${DRIVE_API_BASE}/files/${driveFileId}?alt=media&supportsAllDrives=true`,
            {
                headers: {
                    Authorization: `Bearer ${googleAccessToken}`,
                },
                signal: AbortSignal.any([request.signal, AbortSignal.timeout(120_000)]),
            }
        );

        if (!driveResponse.ok) {
            await driveResponse.body?.cancel().catch(() => {});
            logger.error('upload', 'Drive download failed', { status: driveResponse.status });
            return NextResponse.json(
                { error: `Failed to download from Drive: ${driveResponse.status}` },
                { status: driveResponse.status }
            );
        }

        // Step 2: Stream into memory while enforcing byte cap incrementally
        const contentType = driveResponse.headers.get('content-type') || 'application/octet-stream';
        const maxVideoBytes = transcodeFunctionUrl ? MAX_DIRECT_VIDEO_WITH_TRANSCODER_BYTES : MAX_DIRECT_VIDEO_BYTES;
        const maxBytes = assetType === 'image' ? MAX_IMAGE_BYTES : maxVideoBytes;
        const declared = Number(driveResponse.headers.get('content-length') || 0);
        const fileBuffer = await readResponseBytes(driveResponse, maxBytes);
        if (!fileBuffer) {
            const sizeLabel = declared > maxBytes ? `${Math.round(declared / 1048576)} MB, ` : '';
            return NextResponse.json(
                { error: `This file is ${sizeLabel}over the ${maxBytes / 1048576} MB this upload takes. Export a smaller file.` },
                { status: 413 }
            );
        }

        logger.info('upload', `Downloaded ${fileBuffer.byteLength} bytes, uploading to Meta`, { contentType });

        // Step 3: Upload to Meta
        if (assetType === 'image') {
            const formData = new FormData();
            formData.append('bytes', fileBuffer.toString('base64'));
            if (fileName) {
                formData.append('name', fileName);
            }

            const metaResponse = await fetch(
                `${GRAPH_API_BASE}/${adAccountId}/adimages`,
                {
                    method: 'POST',
                    headers: { Authorization: `Bearer ${metaAccessToken}` },
                    body: formData,
                    signal: AbortSignal.timeout(120_000),
                }
            );

            const metaData = await metaResponse.json().catch(() => ({}));
            noteMetaUsage(metaResponse, 'upload', !metaResponse.ok || !!metaData.error);

            if (!metaResponse.ok || metaData.error) {
                logger.error('upload', 'Meta image upload error', { metaError: serializeMetaError(metaData) });
                return NextResponse.json(
                    {
                        error: metaData.error?.message || `Failed to upload image to Meta (${metaResponse.status})`,
                        errorCode: metaData.error?.code,
                        details: metaData.error,
                    },
                    { status: metaResponse.status || 500 }
                );
            }

            // Response format: { images: { [fileName]: { hash: string, ... } } }
            const images = metaData.images && typeof metaData.images === 'object' ? metaData.images : null;
            const imageInfo = images
                ? (Object.values(images)[0] as { hash?: string; url?: string } | undefined)
                : undefined;

            if (!imageInfo?.hash) {
                return NextResponse.json(
                    { error: 'No image hash returned from Meta' },
                    { status: 500 }
                );
            }

            logger.info('upload', 'Image transfer success', { driveFileId, hash: imageInfo.hash });

            return NextResponse.json({
                success: true,
                type: 'image',
                hash: imageInfo.hash,
                url: imageInfo.url,
            });
        } else {
            // ── Video Upload (small files only) ──────────────────────────
            const formData = new FormData();

            let videoMimeType = 'video/mp4';
            if (contentType.startsWith('video/')) {
                videoMimeType = contentType;
            } else if (fileName) {
                const ext = fileName.toLowerCase().split('.').pop();
                const mimeMap: Record<string, string> = {
                    'mp4': 'video/mp4',
                    'mov': 'video/quicktime',
                    'avi': 'video/x-msvideo',
                    'wmv': 'video/x-ms-wmv',
                    'webm': 'video/webm',
                    'm4v': 'video/x-m4v',
                };
                if (ext && mimeMap[ext]) {
                    videoMimeType = mimeMap[ext];
                }
            }

            logger.debug('upload', 'Video direct upload (no transcode)', { contentType, inferred: videoMimeType, fileName });

            // Zero-copy view over the Buffer's backing ArrayBuffer avoids doubling peak RAM
            const view = new Uint8Array(fileBuffer.buffer as ArrayBuffer, fileBuffer.byteOffset, fileBuffer.byteLength);
            const blob = new Blob([view], { type: videoMimeType });
            formData.append('source', blob, fileName || 'video.mp4');

            const metaResponse = await fetch(
                `${GRAPH_API_BASE}/${adAccountId}/advideos`,
                {
                    method: 'POST',
                    headers: { Authorization: `Bearer ${metaAccessToken}` },
                    body: formData,
                    signal: AbortSignal.timeout(180_000),
                }
            );

            const metaData = await metaResponse.json().catch(() => ({}));
            noteMetaUsage(metaResponse, 'upload', !metaResponse.ok || !!metaData.error);

            if (!metaResponse.ok || metaData.error) {
                logger.error('upload', 'Meta video upload error', { metaError: serializeMetaError(metaData) });
                return NextResponse.json(
                    {
                        error: metaData.error?.message || `Failed to upload video to Meta (${metaResponse.status})`,
                        errorCode: metaData.error?.code,
                        details: metaData.error,
                    },
                    { status: metaResponse.status || 500 }
                );
            }

            if (!metaData.id) {
                return NextResponse.json(
                    { error: 'No video ID returned from Meta' },
                    { status: 500 }
                );
            }

            logger.info('upload', 'Video transfer success (direct)', { driveFileId, videoId: metaData.id });

            return NextResponse.json({
                success: true,
                type: 'video',
                videoId: metaData.id,
                status: 'processing',
            });
        }

    } catch (error) {
        logger.error('upload', 'Drive-to-Meta transfer error', { error: serializeError(error) });
        return NextResponse.json(
            { error: 'Failed to transfer file from Drive to Meta' },
            { status: 500 }
        );
    }
});
