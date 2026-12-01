'use client';

import React, { useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, Film, Image as ImageIcon, Play, Plus, X } from 'lucide-react';
import type { AdType, Asset } from '@/types';
import { isSingleAdType } from '@/types/ad-types';
import { PLACEMENT_LABELS, shapeLabel, singleAdSizes } from '@/lib/meta/multiMedia';
import { useAuth } from '@/components/AuthContext';
import { thumbSrc } from '@/components/SingleSizes';

interface FocusCreativeProps {
    assets: Asset[];
    adType?: AdType;
    /** Controlled selected asset index (keeps MediaStacks / SingleSizes in sync). */
    activeIndex?: number;
    onSelectIndex?: (index: number) => void;
    onEdit: () => void;
    onClear: () => void;
}

/** Width / height, from Drive's pixel size; square when unknown. */
function ratioOf(asset: Asset): number {
    const d = asset.dimensions;
    return d && d.width > 0 && d.height > 0 ? d.width / d.height : 1;
}

const BOX = 168;   // the front card fits in a BOX × BOX square
const OFFSET = 10; // each card behind peeks out this far

/**
 * Focus view's creative, kept compact so the copy gets the room: the ad's
 * assets as one stack at their real shapes, front card first. Click a card
 * or the arrows to bring the next one forward. Single ads say where each size
 * runs; carousels number their cards.
 */
export function FocusCreative({ assets, adType, activeIndex, onSelectIndex, onEdit, onClear }: FocusCreativeProps) {
    const { driveAccessToken } = useAuth();
    const [internalFront, setInternalFront] = useState(0);
    const [playing, setPlaying] = useState(false);
    const rawFront = activeIndex ?? internalFront;
    const current = Math.min(rawFront, Math.max(assets.length - 1, 0));
    const currentAssetId = assets[current]?.id ?? '';
    const [prevAssetId, setPrevAssetId] = useState(currentAssetId);
    if (currentAssetId !== prevAssetId) {
        setPrevAssetId(currentAssetId);
        setPlaying(false);
    }
    const setFront = (next: number) => {
        setInternalFront(next);
        onSelectIndex?.(next);
    };

    // Single ads: the placement each size publishes to (same rule as publish)
    const captions = useMemo(() => {
        const map = new Map<number, string>();
        if (isSingleAdType(adType) && assets.length > 1) {
            const { sizes, skipped } = singleAdSizes(assets);
            sizes.forEach(s => map.set(s.index, PLACEMENT_LABELS[s.placement]));
            skipped.forEach(s => map.set(s.index, `Won't publish: ${s.reason}`));
        } else if (adType === 'carousel') {
            assets.forEach((_, i) => map.set(i, `Card ${i + 1}`));
        } else if (assets.length > 1) {
            map.set(0, 'Lead');
        }
        return map;
    }, [assets, adType]);

    if (assets.length === 0) {
        return (
            <button
                onClick={onEdit}
                className="w-32 h-44 rounded-xl border-2 border-dashed border-border flex flex-col items-center justify-center gap-1.5 hover:border-accent-drive hover:bg-accent-drive/5 transition-colors"
            >
                <Plus className="w-6 h-6 text-foreground-subtle" />
                <span className="text-xs text-foreground-subtle">Add creative</span>
            </button>
        );
    }

    const go = (step: number) => {
        setPlaying(false);
        setFront((current + step + assets.length) % assets.length);
    };
    // Draw order: front card last, the rest behind it in row order
    const behind = assets.map((_, i) => i).filter(i => i !== current).slice(0, 3);
    const spread = behind.length * OFFSET;
    const asset = assets[current];
    const ratio = ratioOf(asset);
    const w = Math.round(ratio >= 1 ? BOX : BOX * ratio);
    const h = Math.round(ratio >= 1 ? BOX / ratio : BOX);
    const src = thumbSrc(asset);
    const canPlay = asset.type === 'video' && !!asset.driveFileId && !!driveAccessToken;
    const shape = shapeLabel(asset.dimensions);
    const caption = captions.get(current);

    return (
        <div className="flex flex-col items-start gap-1.5" style={{ width: BOX + spread }}>
            <div className="relative" style={{ width: BOX + spread, height: BOX + spread }}>
                {[...behind].reverse().map((i, depth) => {
                    const pos = behind.length - depth; // 1 = just behind the front
                    const a = assets[i];
                    const r = ratioOf(a);
                    const bw = Math.round(r >= 1 ? BOX : BOX * r);
                    const bh = Math.round(r >= 1 ? BOX / r : BOX);
                    const bs = thumbSrc(a);
                    return (
                        <button
                            key={a.id || i}
                            type="button"
                            onClick={() => { setPlaying(false); setFront(i); }}
                            className="absolute rounded-lg overflow-hidden border border-border bg-background-tertiary shadow-md opacity-70 hover:opacity-100 transition-opacity"
                            style={{ width: bw, height: bh, left: pos * OFFSET, bottom: spread - pos * OFFSET }}
                            title={a.name}
                            aria-label={`Show ${a.name}`}
                        >
                            {bs && <img src={bs} alt="" className="w-full h-full object-cover" />}
                        </button>
                    );
                })}
                <div
                    className="absolute rounded-lg overflow-hidden border border-border bg-background-tertiary shadow-lg group"
                    style={{ width: w, height: h, left: 0, bottom: spread }}
                    title={asset.name}
                >
                    {playing && canPlay ? (
                        <>
                            <video
                                src={`/api/video-proxy?fileId=${asset.driveFileId}`}
                                autoPlay
                                muted
                                playsInline
                                loop
                                className="w-full h-full object-cover"
                            />
                            <button
                                onClick={() => setPlaying(false)}
                                className="absolute top-1 right-1 p-0.5 rounded-full bg-black/70 hover:bg-black/90 text-white"
                                title="Stop preview"
                                aria-label="Stop preview"
                            >
                                <X className="w-3 h-3" />
                            </button>
                        </>
                    ) : src ? (
                        <img src={src} alt={asset.name} className="w-full h-full object-cover" />
                    ) : (
                        <div className="w-full h-full flex items-center justify-center">
                            {asset.type === 'video'
                                ? <Film className="w-7 h-7 text-foreground-muted" />
                                : <ImageIcon className="w-7 h-7 text-foreground-muted" />}
                        </div>
                    )}
                    {canPlay && !playing && (
                        <button
                            onClick={() => setPlaying(true)}
                            className="absolute inset-0 flex items-center justify-center bg-black/20 opacity-0 group-hover:opacity-100 transition-opacity"
                            title="Preview video"
                            aria-label={`Preview ${asset.name}`}
                        >
                            <span className="w-8 h-8 rounded-full bg-white/90 flex items-center justify-center shadow-lg">
                                <Play className="w-4 h-4 text-black ml-0.5" />
                            </span>
                        </button>
                    )}
                    {!playing && (
                        <span className="absolute bottom-1 left-1 px-1.5 py-0.5 text-[10px] font-semibold rounded bg-black/60 text-white pointer-events-none">
                            {asset.type === 'video' ? 'VID' : 'IMG'}{shape ? ` · ${shape}` : ''}
                        </span>
                    )}
                </div>
            </div>

            <div className="w-full flex items-center gap-1 text-[11px]">
                {assets.length > 1 && (
                    <button onClick={() => go(-1)} className="p-0.5 rounded hover:bg-white/10 text-foreground-muted" aria-label="Previous asset">
                        <ChevronLeft className="w-3.5 h-3.5" />
                    </button>
                )}
                <span className={`flex-1 min-w-0 truncate ${caption?.startsWith("Won't") ? 'text-amber-400' : 'text-foreground-muted'}`}>
                    {assets.length > 1 && <span className="tabular-nums text-foreground-subtle">{current + 1}/{assets.length} </span>}
                    {caption}
                </span>
                {assets.length > 1 && (
                    <button onClick={() => go(1)} className="p-0.5 rounded hover:bg-white/10 text-foreground-muted" aria-label="Next asset">
                        <ChevronRight className="w-3.5 h-3.5" />
                    </button>
                )}
            </div>
            <div className="flex items-center gap-3 text-[11px]">
                <button onClick={onEdit} className="font-medium text-foreground-muted hover:text-foreground transition-colors">
                    Edit
                </button>
                <span className="w-px h-3 bg-border" />
                <button
                    onClick={() => { setPlaying(false); setFront(0); onClear(); }}
                    className="font-medium text-red-400/70 hover:text-red-400 transition-colors"
                >
                    Clear
                </button>
            </div>
        </div>
    );
}
