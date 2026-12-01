'use client';

import React from 'react';
import { Film, Image as ImageIcon } from 'lucide-react';
import type { Asset } from '@/types';
import { PLACEMENT_LABELS, singleAdSizes, VARIANT_LABELS } from '@/lib/meta/multiMedia';

interface SingleSizesProps {
    assets: Asset[];
    size?: 'md' | 'lg';
    /** Index into `assets` currently previewed elsewhere; its card is ringed. */
    selectedIndex?: number;
    onSelect?: (assetIndex: number) => void;
}

const SIZES = {
    md: { card: 48, label: 'text-[10px]', icon: 'w-4 h-4' },
    lg: { card: 64, label: 'text-[11px]', icon: 'w-5 h-5' },
} as const;

/** Best thumbnail an asset has: the permanent one, the cached copy, then Drive's. */
export const thumbSrc = (asset: Asset) => asset.permanentThumbnailUrl || asset.cachedThumbnail || asset.thumbnailUrl;

/**
 * A Single Image / Single Video ad's sizes and where each one goes, from the
 * same singleAdSizes the publish wizard sends. Assets that won't publish are
 * listed with the reason.
 */
export function SingleSizes({ assets, size = 'md', selectedIndex, onSelect }: SingleSizesProps) {
    const { sizes, skipped } = singleAdSizes(assets);
    const { card, label, icon } = SIZES[size];

    return (
        <div className="space-y-2">
            <div className="flex flex-wrap items-start gap-x-4 gap-y-3">
                {sizes.map(({ asset, index, variant, placement }) => {
                    const src = thumbSrc(asset);
                    const Wrapper = onSelect ? 'button' : 'div';
                    return (
                        <Wrapper
                            key={asset.id || index}
                            {...(onSelect ? { type: 'button' as const, onClick: () => onSelect(index) } : {})}
                            className={`flex flex-col items-center rounded-lg ${onSelect ? 'p-1 -m-1 hover:bg-white/5 transition-colors cursor-pointer' : ''}`}
                            title={asset.name}
                        >
                            <div
                                className={`relative rounded-md overflow-hidden bg-background border ${index === selectedIndex ? 'border-accent-primary ring-1 ring-accent-primary' : 'border-border'}`}
                                style={{ width: card, height: card }}
                            >
                                {src ? (
                                    <img src={src} alt={asset.name} className="w-full h-full object-cover" />
                                ) : (
                                    <div className="w-full h-full flex items-center justify-center">
                                        {asset.type === 'video'
                                            ? <Film className={`${icon} text-foreground-muted`} />
                                            : <ImageIcon className={`${icon} text-foreground-muted`} />}
                                    </div>
                                )}
                            </div>
                            <span className={`mt-1 leading-tight whitespace-nowrap font-semibold text-foreground ${label}`}>
                                {variant ? VARIANT_LABELS[variant] : 'Size?'}
                            </span>
                            <span className={`leading-tight whitespace-nowrap text-foreground-muted ${label}`}>
                                {PLACEMENT_LABELS[placement]}
                            </span>
                        </Wrapper>
                    );
                })}
            </div>
            {skipped.length > 0 && (
                <ul className="text-[10px] leading-tight text-amber-400 space-y-0.5">
                    {skipped.map(({ asset, index, reason }) => (
                        <li key={asset.id || index}>
                            Won&apos;t publish: {asset.name} ({reason})
                        </li>
                    ))}
                </ul>
            )}
        </div>
    );
}
