'use client';

import { useEffect, useRef } from 'react';
import { Campaign } from '@/types';
import { getCachedThumbnailUrl } from '@/lib/firebase/thumbnailCache';

/**
 * Resolves permanent thumbnail URLs for row assets that are missing them.
 *
 * Runs once per campaign load, computes a `driveFileId -> permanentThumbnailUrl`
 * map, and passes it with the originating `campaignId` so the caller can patch
 * only those assets onto the latest rows without clobbering concurrent edits
 * or writing into a different campaign after a tab switch.
 */
export function useThumbnailResolver(
    campaign: Campaign | null,
    onResolved: (campaignId: string, urlByDriveFileId: Record<string, string>) => void
) {
    const resolvedCampaignId = useRef<string | null>(null);
    const onResolvedRef = useRef(onResolved);
    useEffect(() => { onResolvedRef.current = onResolved; });

    useEffect(() => {
        const campaignId = campaign?.id;
        if (!campaignId || !campaign.rows?.length) return;
        if (resolvedCampaignId.current === campaignId) return;
        resolvedCampaignId.current = campaignId;

        // Collect unique Drive file IDs missing a permanent URL
        const missingIds = new Set<string>();
        for (const row of campaign.rows) {
            for (const asset of row.assets ?? []) {
                if (!asset.permanentThumbnailUrl && asset.driveFileId) {
                    missingIds.add(asset.driveFileId);
                }
            }
        }
        if (missingIds.size === 0) return;

        let cancelled = false;
        (async () => {
            const entries = await Promise.all(
                [...missingIds].map(async (driveFileId) => {
                    const url = await getCachedThumbnailUrl(driveFileId);
                    return url ? ([driveFileId, url] as const) : null;
                })
            );
            if (cancelled) return;
            const resolved: Record<string, string> = {};
            for (const entry of entries) {
                if (entry) resolved[entry[0]] = entry[1];
            }
            if (Object.keys(resolved).length > 0) {
                onResolvedRef.current(campaignId, resolved);
            }
        })();

        return () => { cancelled = true; };
    }, [campaign?.id, campaign?.rows]);
}
