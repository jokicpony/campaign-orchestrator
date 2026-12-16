import * as ff from '@google-cloud/functions-framework';
import type { Request, Response } from '@google-cloud/functions-framework';
import { createWriteStream, unlinkSync, statSync } from 'fs';
import { open } from 'fs/promises';
import { pipeline } from 'stream/promises';
import { Readable, Transform } from 'stream';
import { spawn } from 'child_process';
import { tmpdir } from 'os';
import { join } from 'path';
import { randomUUID, timingSafeEqual } from 'crypto';

// ── Constants ────────────────────────────────────────────────────────────────

const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
// Keep in lockstep with src/lib/meta/constants.ts
const GRAPH_API_VERSION = 'v25.0';
const GRAPH_API_BASE = `https://graph.facebook.com/${GRAPH_API_VERSION}`;

// Gen2 Cloud Run /tmp is RAM-backed against the 4 GiB instance limit.
// Cap both source download and FFmpeg output to leave headroom for Node + x264.
const MAX_DOWNLOAD_BYTES = 750 * 1024 * 1024; // 750 MiB
const MAX_OUTPUT_BYTES = 1024 * 1024 * 1024;  // 1 GiB
const MAX_DURATION_SECONDS = 1800;            // 30 min max ad video duration
const MAX_CHUNK_BYTES = 100 * 1024 * 1024;    // 100 MiB safety ceiling per Meta chunk
const MAX_UPLOAD_CHUNKS = 500;
const FFMPEG_TIMEOUT_MS = 420_000; // 7 min (within 540 s function timeout)
const STDERR_MAX_CHARS = 8_000;
const ALLOWED_VIDEO_EXTENSIONS = new Set(['mp4', 'mov', 'm4v', 'avi', 'webm', 'mkv', 'wmv']);

// ── Types ────────────────────────────────────────────────────────────────────

interface TranscodeRequest {
    googleAccessToken: string;
    metaAccessToken: string;
    adAccountId: string;
    driveFileId: string;
    fileName?: string;
}

interface MetaErrorEnvelope {
    message?: string;
    type?: string;
    code?: number;
    error_subcode?: number;
    error_user_title?: string;
    error_user_msg?: string;
    fbtrace_id?: string;
}

interface MetaUsageReading {
    pct: number;
    tier?: string;
    regainMinutes?: number;
}

interface TranscodeResponse {
    success: boolean;
    videoId?: string;
    status?: string;
    error?: string;
    errorCode?: number;
    details?: MetaErrorEnvelope;
    originalSize?: number;
    transcodedSize?: number;
    metaUsage?: MetaUsageReading;
}

class MetaUploadError extends Error {
    readonly code?: number;
    readonly httpStatus: number;
    readonly details?: MetaErrorEnvelope;
    readonly metaUsage?: MetaUsageReading;
    constructor(message: string, httpStatus: number, details?: MetaErrorEnvelope, metaUsage?: MetaUsageReading) {
        super(message);
        this.name = 'MetaUploadError';
        this.httpStatus = httpStatus;
        this.code = details?.code;
        this.details = details;
        this.metaUsage = metaUsage;
    }
}

function readMetaUsageHeaders(headers: Headers): MetaUsageReading | null {
    const parseJson = (name: string): unknown => {
        const raw = headers.get(name);
        if (!raw) return undefined;
        try { return JSON.parse(raw); } catch { return undefined; }
    };
    const num = (v: unknown): number | undefined => {
        const n = typeof v === 'string' ? Number(v) : v;
        return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
    };
    const account = parseJson('x-ad-account-usage') as Record<string, unknown> | undefined;
    const buc = parseJson('x-business-use-case-usage') as Record<string, unknown> | undefined;
    const app = parseJson('x-app-usage') as Record<string, unknown> | undefined;
    if (!account && !buc && !app) return null;

    const pcts: number[] = [];
    let tier: string | undefined;
    let regainMinutes: number | undefined;
    if (account && typeof account === 'object') {
        const p = num(account.acc_id_util_pct);
        if (p !== undefined) pcts.push(p);
        if (typeof account.ads_api_access_tier === 'string') tier = account.ads_api_access_tier;
    }
    if (buc && typeof buc === 'object') {
        for (const entries of Object.values(buc)) {
            if (!Array.isArray(entries)) continue;
            for (const e of entries as Array<Record<string, unknown>>) {
                if (!e || typeof e !== 'object') continue;
                for (const key of ['call_count', 'total_cputime', 'total_time']) {
                    const p = num(e[key]);
                    if (p !== undefined) pcts.push(p);
                }
                const regain = num(e.estimated_time_to_regain_access);
                if (regain !== undefined && regain > 0) regainMinutes = Math.max(regainMinutes ?? 0, regain);
                if (!tier && typeof e.ads_api_access_tier === 'string') tier = e.ads_api_access_tier;
            }
        }
    }
    if (app && typeof app === 'object') {
        for (const key of ['call_count', 'total_cputime', 'total_time']) {
            const p = num(app[key]);
            if (p !== undefined) pcts.push(p);
        }
    }
    return {
        pct: Math.round((pcts.length ? Math.max(...pcts) : 0) * 10) / 10,
        ...(tier && { tier }),
        ...(regainMinutes !== undefined && { regainMinutes }),
    };
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function log(phase: string, message: string, data?: Record<string, unknown>) {
    const entry = { phase, message, ...data, timestamp: new Date().toISOString() };
    console.log(JSON.stringify(entry));
}

/**
 * Download a file from Google Drive to a local temp path while enforcing a
 * streaming byte cap so oversized files cannot OOM the RAM-backed /tmp volume.
 */
async function downloadFromDrive(
    driveFileId: string,
    googleAccessToken: string,
    destPath: string,
    signal?: AbortSignal,
): Promise<number> {
    log('download', 'Starting Drive download', { driveFileId });

    const fetchSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(180_000)])
        : AbortSignal.timeout(180_000);
    const res = await fetch(
        `${DRIVE_API_BASE}/files/${driveFileId}?alt=media&supportsAllDrives=true`,
        {
            headers: { Authorization: `Bearer ${googleAccessToken}` },
            signal: fetchSignal,
        },
    );

    if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`Drive download failed: HTTP ${res.status}`);
    }

    const declared = Number(res.headers.get('content-length') || 0);
    if (Number.isFinite(declared) && declared > MAX_DOWNLOAD_BYTES) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`Source video exceeds ${Math.round(MAX_DOWNLOAD_BYTES / 1048576)} MB limit`);
    }

    if (!res.body) {
        throw new Error('Drive response has no body');
    }

    let total = 0;
    const limiter = new Transform({
        transform(chunk: Buffer, _encoding, cb) {
            total += chunk.length;
            if (total > MAX_DOWNLOAD_BYTES) {
                cb(new Error(`Source video exceeds ${Math.round(MAX_DOWNLOAD_BYTES / 1048576)} MB limit`));
                return;
            }
            cb(null, chunk);
        },
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const nodeReadable = Readable.fromWeb(res.body as any);
    await pipeline(nodeReadable, limiter, createWriteStream(destPath));

    const { size } = statSync(destPath);
    log('download', 'Drive download complete', { driveFileId, bytes: size });
    return size;
}

/**
 * Transcode a video using FFmpeg to Meta's recommended spec:
 * H.264 8-bit (yuv420p for 10-bit HDR / ProRes compatibility), max 1920 long
 * edge & 1080 short edge (handles both landscape and 4K 9:16 vertical),
 * 8 Mbps cap, AAC audio, MP4 faststart.
 */
function transcode(inputPath: string, outputPath: string, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(new Error('Transcode cancelled'));
            return;
        }
        log('transcode', 'Starting FFmpeg transcode', { inputPath, outputPath });

        const args = [
            // Restrict FFmpeg strictly to local files — blocks network/pipe SSRF
            '-protocol_whitelist', 'file',
            '-i', inputPath,
            '-t', String(MAX_DURATION_SECONDS),
            '-fs', String(MAX_OUTPUT_BYTES),
            '-c:v', 'libx264',
            '-pix_fmt', 'yuv420p',
            '-preset', 'ultrafast',
            '-crf', '23',
            '-maxrate', '8M',
            '-bufsize', '16M',
            // Cap long edge at 1920 and short edge at 1080, preserving aspect ratio & even dims
            '-vf', "scale='if(gt(iw,ih),min(1920,iw),-2)':'if(gt(iw,ih),-2,min(1920,ih))',scale='if(gt(iw,ih),-2,min(1080,iw))':'if(gt(iw,ih),min(1080,ih),-2)'",
            '-c:a', 'aac',
            '-b:a', '128k',
            '-movflags', '+faststart',
            '-y',
            outputPath,
        ];

        // Isolate FFmpeg env so TRANSCODE_API_KEY and GCP metadata env vars are never inherited
        const proc = spawn('ffmpeg', args, {
            stdio: ['ignore', 'ignore', 'pipe'],
            env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
        });
        let settled = false;
        const onAbort = () => {
            proc.kill('SIGKILL');
            finish(new Error('Transcode cancelled (client disconnected)'));
        };
        const finish = (err?: Error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            if (err) reject(err);
            else resolve();
        };

        signal?.addEventListener('abort', onAbort, { once: true });

        const timer = setTimeout(() => {
            proc.kill('SIGKILL');
            finish(new Error('FFmpeg timed out during transcoding'));
        }, FFMPEG_TIMEOUT_MS);

        let stderr = '';
        proc.stderr.on('data', (chunk: Buffer) => {
            stderr += chunk.toString();
            if (stderr.length > STDERR_MAX_CHARS) {
                stderr = stderr.slice(-STDERR_MAX_CHARS);
            }
        });

        proc.on('close', (code) => {
            if (code === 0) {
                const { size } = statSync(outputPath);
                log('transcode', 'FFmpeg transcode complete', { outputBytes: size });
                finish();
            } else {
                log('transcode', 'FFmpeg failed', { code, stderr: stderr.slice(-500) });
                finish(new Error(`Video transcoding failed (exit code ${code})`));
            }
        });

        proc.on('error', (err) => {
            log('transcode', 'FFmpeg spawn error', { error: err.message });
            finish(new Error('Video transcoding failed to start'));
        });
    });
}

/**
 * Upload the transcoded file with Meta's resumable (chunked) video upload:
 * start → transfer each chunk Meta asks for → finish. Only one chunk is in
 * memory at a time.
 */
async function uploadToMeta(
    filePath: string,
    metaAccessToken: string,
    adAccountId: string,
    fileName?: string,
): Promise<{ videoId: string; metaUsage?: MetaUsageReading }> {
    const fileSize = statSync(filePath).size;
    const uploadName = fileName ? fileName.replace(/\.[^.]+$/, '.mp4') : 'video.mp4';
    log('upload', 'Starting Meta upload (chunked)', { adAccountId, fileName: uploadName, fileSize });

    type Phase = {
        upload_session_id?: string;
        video_id?: string;
        start_offset?: string;
        end_offset?: string;
        success?: boolean;
        error?: MetaErrorEnvelope;
    };

    let peakUsage: MetaUsageReading | undefined;
    const recordUsage = (headers: Headers) => {
        const reading = readMetaUsageHeaders(headers);
        if (!reading) return;
        if (!peakUsage || reading.pct >= peakUsage.pct) {
            peakUsage = { ...reading, tier: reading.tier ?? peakUsage?.tier };
        }
    };

    const call = async (fields: Record<string, string | Blob>): Promise<Phase> => {
        const form = new FormData();
        for (const [k, v] of Object.entries(fields)) form.append(k, v);
        const res = await fetch(`${GRAPH_API_BASE}/${adAccountId}/advideos`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${metaAccessToken}` },
            body: form,
            signal: AbortSignal.timeout(120_000),
        });
        recordUsage(res.headers);
        const data = (await res.json().catch(() => null)) as Phase | null;
        if (!res.ok || !data || data.error) {
            log('upload', 'Meta upload error', { phase: fields.upload_phase, status: res.status, error: data?.error, metaUsage: peakUsage });
            throw new MetaUploadError(
                data?.error?.message || `Meta upload failed (${fields.upload_phase}, HTTP ${res.status})`,
                res.status || 502,
                data?.error,
                peakUsage,
            );
        }
        return data;
    };

    const started = await call({ upload_phase: 'start', file_size: String(fileSize) });
    const sessionId = started.upload_session_id;
    const videoId = started.video_id;
    if (!sessionId || !videoId) throw new Error('Meta did not start an upload session');

    const file = await open(filePath, 'r');
    try {
        let start = Number(started.start_offset ?? 0);
        let end = Number(started.end_offset ?? 0);
        let chunks = 0;

        while (start < end) {
            chunks++;
            if (chunks > MAX_UPLOAD_CHUNKS) {
                throw new Error('Meta video upload exceeded maximum chunk count');
            }
            if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end > fileSize) {
                throw new Error(`Invalid Meta upload offset range: ${start}-${end} (fileSize=${fileSize})`);
            }
            const length = end - start;
            if (length > MAX_CHUNK_BYTES) {
                throw new Error(`Meta requested chunk larger than safety limit (${length} bytes)`);
            }

            const chunk = Buffer.allocUnsafe(length);
            let filled = 0;
            while (filled < length) {
                const { bytesRead } = await file.read(chunk, filled, length - filled, start + filled);
                if (bytesRead <= 0) {
                    throw new Error(`Unexpected EOF reading transcoded video at offset ${start + filled}`);
                }
                filled += bytesRead;
            }

            const view = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
            const next = await call({
                upload_phase: 'transfer',
                upload_session_id: sessionId,
                start_offset: String(start),
                video_file_chunk: new Blob([view], { type: 'video/mp4' }),
            });
            const nextStart = Number(next.start_offset);
            const nextEnd = Number(next.end_offset);
            if (!Number.isFinite(nextStart) || !Number.isFinite(nextEnd)) {
                throw new Error('Meta returned invalid next upload offsets');
            }
            if (nextStart < nextEnd && nextStart <= start) {
                throw new Error(`Meta upload offset did not advance (${start} -> ${nextStart})`);
            }
            start = nextStart;
            end = nextEnd;
        }
    } finally {
        await file.close();
    }

    await call({ upload_phase: 'finish', upload_session_id: sessionId, title: uploadName });
    log('upload', 'Meta upload success', { videoId, metaUsage: peakUsage });
    return { videoId, metaUsage: peakUsage };
}

/**
 * Clean up temp files, swallowing any errors.
 */
function cleanup(...paths: string[]) {
    for (const p of paths) {
        try {
            unlinkSync(p);
        } catch {
            // Ignore — file may not exist
        }
    }
}

// ── Auth ─────────────────────────────────────────────────────────────────────

function isValidApiKey(provided: string | string[] | undefined, expected: string): boolean {
    if (typeof provided !== 'string' || provided.length === 0) return false;
    const a = Buffer.from(provided);
    const b = Buffer.from(expected);
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
}

// ── Cloud Function Entry Point ───────────────────────────────────────────────

ff.http('transcodeAndUpload', async (req: Request, res: Response) => {
    if (req.method !== 'POST') {
        res.status(405).json({ error: 'Method not allowed' });
        return;
    }

    const expectedKey = process.env.TRANSCODE_API_KEY;
    if (!expectedKey) {
        log('auth', 'TRANSCODE_API_KEY is not set — refusing request');
        res.status(500).json({ error: 'Server misconfigured' });
        return;
    }
    if (!isValidApiKey(req.headers['x-api-key'], expectedKey)) {
        res.status(401).json({ error: 'Unauthorized: invalid or missing API key' });
        return;
    }

    const rawBody = (req.body && typeof req.body === 'object' ? req.body : {}) as Partial<TranscodeRequest>;
    const googleAccessToken = typeof rawBody.googleAccessToken === 'string' ? rawBody.googleAccessToken : '';
    const metaAccessToken = typeof rawBody.metaAccessToken === 'string' ? rawBody.metaAccessToken : '';
    const adAccountId = typeof rawBody.adAccountId === 'string' ? rawBody.adAccountId : '';
    const driveFileId = typeof rawBody.driveFileId === 'string' ? rawBody.driveFileId : '';
    const fileName = typeof rawBody.fileName === 'string' ? rawBody.fileName : undefined;

    if (!googleAccessToken || !metaAccessToken || !adAccountId || !driveFileId) {
        res.status(400).json({
            error: 'Missing required fields: googleAccessToken, metaAccessToken, adAccountId, driveFileId',
        });
        return;
    }

    if (!/^(act_)?\d{1,30}$/.test(adAccountId) || !/^[A-Za-z0-9_-]{1,200}$/.test(driveFileId)) {
        res.status(400).json({ error: 'Invalid adAccountId or driveFileId' });
        return;
    }

    const jobId = randomUUID().slice(0, 8);
    const inputPath = join(tmpdir(), `${jobId}-input${getExtension(fileName)}`);
    const outputPath = join(tmpdir(), `${jobId}-output.mp4`);
    const abortController = new AbortController();
    const onDisconnect = () => {
        if (!res.writableEnded) abortController.abort();
    };
    req.on('close', onDisconnect);

    try {
        log('start', `Job ${jobId}: transcode-and-upload`, { driveFileId, fileName });

        // 1. Download from Drive
        const originalSize = await downloadFromDrive(driveFileId, googleAccessToken, inputPath, abortController.signal);

        // 2. Transcode with FFmpeg
        await transcode(inputPath, outputPath, abortController.signal);

        // Free RAM-backed /tmp immediately before uploading to Meta
        cleanup(inputPath);

        const transcodedSize = statSync(outputPath).size;
        const ratio = originalSize > 0 ? ((1 - transcodedSize / originalSize) * 100).toFixed(1) : '0.0';
        log('stats', `Compression: ${ratio}% reduction`, {
            originalSize,
            transcodedSize,
            reductionPercent: ratio,
        });

        // 3. Upload to Meta
        const { videoId, metaUsage } = await uploadToMeta(outputPath, metaAccessToken, adAccountId, fileName);

        const response: TranscodeResponse = {
            success: true,
            videoId,
            status: 'processing',
            originalSize,
            transcodedSize,
            ...(metaUsage && { metaUsage }),
        };

        log('complete', `Job ${jobId}: success`, { videoId, metaUsage });
        res.status(200).json(response);

    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const metaErr = error instanceof MetaUploadError ? error : null;
        log('error', `Job ${jobId}: failed`, { error: message, errorCode: metaErr?.code, details: metaErr?.details, metaUsage: metaErr?.metaUsage });

        const response: TranscodeResponse = {
            success: false,
            error: message,
            ...(metaErr?.code !== undefined && { errorCode: metaErr.code }),
            ...(metaErr?.details && { details: metaErr.details }),
            ...(metaErr?.metaUsage && { metaUsage: metaErr.metaUsage }),
        };

        res.status(metaErr?.httpStatus ?? 500).json(response);

    } finally {
        req.off('close', onDisconnect);
        cleanup(inputPath, outputPath);
    }
});

/**
 * Extract an allowlisted video file extension from a filename, defaulting to .mp4.
 */
function getExtension(fileName?: string): string {
    const ext = fileName?.split('.').pop()?.toLowerCase();
    return fileName?.includes('.') && ext && ALLOWED_VIDEO_EXTENSIONS.has(ext) ? `.${ext}` : '.mp4';
}
