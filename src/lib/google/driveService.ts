import { Asset } from '@/types';
import { authedFetch } from '@/lib/api/authedFetch';
import { logger } from '@/lib/logger';

const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';

export interface DriveFile {
    id: string;
    name: string;
    mimeType: string;
    thumbnailLink?: string;
    webContentLink?: string;
    imageMediaMetadata?: {
        width: number;
        height: number;
    };
    videoMediaMetadata?: {
        width: number;
        height: number;
        durationMillis: string;
    };
}

export interface DriveListResponse {
    files: DriveFile[];
    nextPageToken?: string;
}

/**
 * List files from a Google Drive folder
 * Supports both My Drive and Shared Drives (Team Drives)
 */
export async function listFolderContents(
    accessToken: string,
    folderId: string,
    pageToken?: string
): Promise<DriveListResponse> {
    const params = new URLSearchParams({
        q: `'${folderId}' in parents and trashed = false and (mimeType contains 'image/' or mimeType contains 'video/')`,
        fields: 'files(id,name,mimeType,thumbnailLink,webContentLink,imageMediaMetadata,videoMediaMetadata),nextPageToken',
        pageSize: '50',
        // Required for Shared Drive access
        supportsAllDrives: 'true',
        includeItemsFromAllDrives: 'true',
    });

    if (pageToken) {
        params.append('pageToken', pageToken);
    }

    const response = await fetch(`${DRIVE_API_BASE}/files?${params.toString()}`, {
        headers: {
            Authorization: `Bearer ${accessToken}`,
        },
    });

    if (!response.ok) {
        if (response.status === 401) {
            throw new DriveAuthError('Drive access token expired');
        }
        if (response.status === 404) {
            throw new DriveFolderError('Folder not found or access denied');
        }
        // Try to get more details from the error response
        try {
            const errorBody = await response.json();
            const errorMessage = errorBody?.error?.message || `Status ${response.status}`;
            throw new Error(`Drive API error: ${errorMessage}`);
        } catch {
            throw new Error(`Drive API error: ${response.status} ${response.statusText}`);
        }
    }

    return response.json();
}

/**
 * Convert Drive file metadata to Asset type
 */
export function driveFileToAsset(file: DriveFile): Asset {
    const isVideo = file.mimeType.startsWith('video/');

    return {
        id: `drive-${file.id}`,
        name: file.name.replace(/\.[^/.]+$/, ''), // Remove extension
        originalName: file.name,
        // Use the original thumbnailLink from Drive API - it's from lh3.googleusercontent.com
        // and doesn't require auth, but can get rate-limited. Staggered loading in UI handles this.
        thumbnailUrl: file.thumbnailLink || '',
        fullUrl: `https://drive.google.com/file/d/${file.id}/view`,
        type: isVideo ? 'video' : 'image',
        driveFileId: file.id,
        dimensions: file.imageMediaMetadata
            ? {
                width: file.imageMediaMetadata.width,
                height: file.imageMediaMetadata.height,
            }
            : file.videoMediaMetadata
                ? {
                    width: file.videoMediaMetadata.width,
                    height: file.videoMediaMetadata.height,
                }
                : undefined,
        duration: file.videoMediaMetadata
            ? parseInt(file.videoMediaMetadata.durationMillis) / 1000
            : undefined,
    };
}

/**
 * Fetch a thumbnail and convert to base64 data URL
 * Uses our server-side proxy to avoid CORS issues with lh3.googleusercontent.com
 */
async function fetchThumbnailAsDataUrl(thumbnailLink: string): Promise<string | null> {
    try {
        // Use our proxy endpoint to avoid CORS issues
        const response = await authedFetch('/api/thumbnail', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url: thumbnailLink }),
        });

        if (!response.ok) return null;

        const data = await response.json();
        return data.data || null;
    } catch {
        return null;
    }
}

/**
 * Load all assets from a Drive folder with thumbnail caching.
 * 
 * For each asset:
 * 1. Check if a permanent thumbnail exists in Firebase Storage (instant)
 * 2. If cached → use permanent URL, skip Drive thumbnail fetch
 * 3. If not cached → fetch Drive thumbnail for immediate display,
 *    then cache to Storage in the background
 */
export async function loadFolderAssets(
    accessToken: string,
    folderId: string,
    onProgress?: (loaded: number, total: number) => void,
    signal?: AbortSignal,
    onAssetCached?: (driveFileId: string, permanentThumbnailUrl: string) => void,
): Promise<Asset[]> {
    // First, collect all file metadata
    const files: DriveFile[] = [];
    let pageToken: string | undefined;

    do {
        if (signal?.aborted) return [];
        const response = await listFolderContents(accessToken, folderId, pageToken);
        files.push(...response.files);
        pageToken = response.nextPageToken;
    } while (pageToken);

    if (signal?.aborted) return [];

    // Import thumbnail cache lazily to avoid circular deps
    const { getOrCreateThumbnail, getCachedThumbnailUrl } = await import('@/lib/firebase/thumbnailCache');

    // Resolve cached Storage URLs and Drive thumbnails with bounded concurrency
    const RESOLVE_CONCURRENCY = 8;
    const assets: Asset[] = new Array(files.length);
    const uncachedAssets: { fileId: string; type: Asset['type'] }[] = [];
    let completed = 0;
    let nextIndex = 0;

    const worker = async () => {
        for (;;) {
            if (signal?.aborted) return;
            const idx = nextIndex++;
            if (idx >= files.length) return;
            const file = files[idx];
            const asset = driveFileToAsset(file);

            // Check Firebase Storage cache first (fast — just a URL lookup)
            if (file.id) {
                const permanentUrl = await getCachedThumbnailUrl(file.id);
                if (signal?.aborted) return;
                if (permanentUrl) {
                    asset.permanentThumbnailUrl = permanentUrl;
                    assets[idx] = asset;
                    completed++;
                    onProgress?.(completed, files.length);
                    continue;
                }
            }

            // Not cached — fetch Drive thumbnail for immediate display
            if (file.thumbnailLink) {
                asset.cachedThumbnail = await fetchThumbnailAsDataUrl(file.thumbnailLink) || undefined;
                if (signal?.aborted) return;
            }

            assets[idx] = asset;
            if (file.id) {
                uncachedAssets.push({ fileId: file.id, type: asset.type });
            }
            completed++;
            onProgress?.(completed, files.length);
        }
    };

    await Promise.all(
        Array.from({ length: Math.min(RESOLVE_CONCURRENCY, files.length) }, () => worker())
    );

    if (signal?.aborted) return [];

    // Background: cache uncached thumbnails to Firebase Storage.
    // Aborts cleanly if the caller unmounts or switches campaigns, and notifies
    // via callback instead of mutating returned Asset objects in place.
    if (uncachedAssets.length > 0) {
        (async () => {
            for (const { fileId, type } of uncachedAssets) {
                if (signal?.aborted) return;
                try {
                    const permanentUrl = await getOrCreateThumbnail(
                        fileId,
                        accessToken,
                        type
                    );
                    if (permanentUrl && !signal?.aborted) {
                        onAssetCached?.(fileId, permanentUrl);
                    }
                } catch (err) {
                    logger.warn('drive', `Background thumbnail cache failed`, { fileId, error: String(err) });
                }
                if (signal?.aborted) return;
                // 200ms stagger to avoid overwhelming the server
                await new Promise(r => setTimeout(r, 200));
            }
        })();
    }

    return assets.filter(Boolean);
}

// Custom error types for better error handling
export class DriveAuthError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'DriveAuthError';
    }
}

export class DriveFolderError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'DriveFolderError';
    }
}
