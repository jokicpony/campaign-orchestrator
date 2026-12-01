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
            const entries = await Promise.all(
                [...missingIds].map(async (driveFileId) => {
                    const url = await getCachedThumbnailUrl(driveFileId);
                    return url ? ([driveFileId, url] as const) : null;
                })
            );
            if (cancelled) return;
            resolvedCampaignId.current = campaignId;
            const resolved: Record<string, string> = {};
            for (const entry of entries) {
                if (entry) resolved[entry[0]] = entry[1];
            }
            if (Object.keys(resolved).length > 0) {
                onResolvedRef.current(campaignId, resolved);
            }
        })();

        return () => { cancelled = true; };
    }, [campaignId, hasRows]);
}
