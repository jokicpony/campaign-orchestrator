'use client';

import { useEffect, useRef } from 'react';
import { Campaign } from '@/types';
import { getCachedThumbnailUrl } from '@/lib/firebase/thumbnailCache';

/**
 * Resolves permanent thumbnail URLs for row assets that are missing them.
 *
 * Runs once per campaign load (surviving StrictMode double-mounts and in-flight
 * row edits), computes a `driveFileId -> permanentThumbnailUrl` map, and passes
 * it with the originating `campaignId` so the caller can patch only those
 * assets onto the latest rows without clobbering concurrent edits or writing
 * into a different campaign after a tab switch.
 */
export function useThumbnailResolver(
    campaign: Campaign | null,
    onResolved: (campaignId: string, urlByDriveFileId: Record<string, string>) => void
) {
    const resolvedCampaignId = useRef<string | null>(null);
    const rowsRef = useRef(campaign?.rows);
    const onResolvedRef = useRef(onResolved);
    useEffect(() => {
        rowsRef.current = campaign?.rows;
        onResolvedRef.current = onResolved;
    });

    const campaignId = campaign?.id ?? null;
    const hasRows = (campaign?.rows?.length ?? 0) > 0;

    useEffect(() => {
        if (!campaignId || !hasRows) return;
        if (resolvedCampaignId.current === campaignId) return;
        const rows = rowsRef.current;
        if (!rows?.length) return;

        // Collect unique Drive file IDs missing a permanent URL
        const missingIds = new Set<string>();
        for (const row of rows) {
            for (const asset of row.assets ?? []) {
                if (!asset.permanentThumbnailUrl && asset.driveFileId) {
                    missingIds.add(asset.driveFileId);
                }
            }
        }
        if (missingIds.size === 0) {
            resolvedCampaignId.current = campaignId;
            return;
        }

        let cancelled = false;
        (async () => {
            const ids = [...missingIds];
            const RESOLVE_CONCURRENCY = 8;
            const resolved: Record<string, string> = {};
            let nextIdx = 0;

            const worker = async () => {
                for (;;) {
                    if (cancelled) return;
                    const idx = nextIdx++;
                    if (idx >= ids.length) return;
                    const driveFileId = ids[idx];
                    const url = await getCachedThumbnailUrl(driveFileId);
                    if (cancelled) return;
                    if (url) resolved[driveFileId] = url;
                }
            };

            await Promise.all(
                Array.from({ length: Math.min(RESOLVE_CONCURRENCY, ids.length) }, () => worker())
            );
            if (cancelled) return;
            resolvedCampaignId.current = campaignId;
            if (Object.keys(resolved).length > 0) {
                onResolvedRef.current(campaignId, resolved);
            }
        })();

        return () => { cancelled = true; };
    }, [campaignId, hasRows]);
}
