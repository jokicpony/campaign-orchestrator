'use client';

import React, { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Image as ImageIcon, Film, Plus, ChevronLeft, ChevronRight, X, Play, CloudOff } from 'lucide-react';
import { Asset } from '@/types';
import { shapeLabel } from '@/lib/meta/multiMedia';

function PortalTooltip({ text, children }: { text: string; children: React.ReactNode }) {
    const triggerRef = useRef<HTMLDivElement>(null);
    const [hovered, setHovered] = useState(false);
    const [pos, setPos] = useState({ top: 0, left: 0 });

    useEffect(() => {
        if (hovered && triggerRef.current) {
            const rect = triggerRef.current.getBoundingClientRect();
            setPos({
                top: rect.top - 8,
                left: rect.left + rect.width / 2,
            });
        }
    }, [hovered]);

    return (
        <>
            <div
                ref={triggerRef}
                onMouseEnter={() => setHovered(true)}
                onMouseLeave={() => setHovered(false)}
                className="absolute bottom-1 right-1 z-[3]"
            >
                {children}
            </div>
            {hovered && createPortal(
                <div
                    style={{
                        position: 'fixed',
                        top: pos.top,
                        left: pos.left,
                        transform: 'translate(-50%, -100%)',
                        zIndex: 9999,
                    }}
                    className="px-2 py-1 rounded bg-black/90 text-white text-[10px] whitespace-nowrap pointer-events-none"
                >
                    {text}
                </div>,
                document.body
            )}
        </>
    );
}

interface AdRowCompactAssetProps {
    assets: Asset[];
    displayedAssetIndex: number;
    isPlayingVideo: boolean;
    driveAccessToken?: string | null;
    onSelectIndex: (index: number) => void;
    onSetPlayingVideo: (playing: boolean) => void;
    onEdit: () => void;
    onClear: () => void;
}

/**
 * Compact vertical creative preview card shown in All-ads view inside AdRow.
 */
export function AdRowCompactAsset({
    assets,
    displayedAssetIndex,
    isPlayingVideo,
    driveAccessToken,
    onSelectIndex,
    onSetPlayingVideo,
    onEdit,
    onClear,
}: AdRowCompactAssetProps) {
    if (assets.length === 0) {
        return (
            <button
                onClick={onEdit}
                className="w-28 h-44 rounded-lg border-2 border-dashed border-border flex flex-col items-center justify-center cursor-pointer hover:border-accent-drive hover:bg-accent-drive/5 transition-colors gap-1"
            >
                <Plus className="w-6 h-6 text-foreground-subtle" />
                <span className="text-xs text-foreground-subtle">Add Asset</span>
            </button>
        );
    }

    const safeIndex = Math.min(displayedAssetIndex, assets.length - 1);
    const displayedAsset = assets[safeIndex] || assets[0];
    const hasMultipleAssets = assets.length > 1;

    return (
        <div className="flex flex-col items-center gap-1">
            <div className="relative">
                {hasMultipleAssets && (
                    <>
                        <div className="absolute top-1 left-1 w-28 h-44 rounded-lg bg-background-tertiary/60 border border-border/40" />
                        <div className="absolute top-0.5 left-0.5 w-28 h-44 rounded-lg bg-background-tertiary/80 border border-border/60" />
                    </>
                )}
                <div className="relative w-28 h-44 rounded-lg overflow-hidden bg-background-tertiary border border-border flex flex-col">
                    <div className="relative flex-1 overflow-hidden group">
                        {isPlayingVideo && displayedAsset.type === 'video' && displayedAsset.driveFileId && driveAccessToken ? (
                            <>
                                <video
                                    src={`/api/video-proxy?fileId=${displayedAsset.driveFileId}`}
                                    autoPlay
                                    muted
                                    playsInline
                                    loop
                                    className="w-full h-full object-cover"
                                />
                                <button
                                    onClick={(e) => { e.stopPropagation(); onSetPlayingVideo(false); }}
                                    className="absolute top-1 right-1 p-0.5 rounded-full bg-black/70 hover:bg-black/90 text-white transition-colors z-10"
                                    title="Stop preview"
                                >
                                    <X className="w-3 h-3" />
                                </button>
                            </>
                        ) : (displayedAsset.permanentThumbnailUrl || displayedAsset.cachedThumbnail || displayedAsset.thumbnailUrl) ? (
                            <>
                                <img
                                    src={displayedAsset.permanentThumbnailUrl || displayedAsset.cachedThumbnail || displayedAsset.thumbnailUrl}
                                    alt={displayedAsset.name}
                                    className="w-full h-full object-cover"
                                />
                                {displayedAsset.type === 'video' && displayedAsset.driveFileId && driveAccessToken && (
                                    <button
                                        onClick={(e) => { e.stopPropagation(); onSetPlayingVideo(true); }}
                                        className="absolute inset-0 flex items-center justify-center bg-black/20 opacity-0 group-hover:opacity-100 transition-opacity"
                                        title="Preview video"
                                    >
                                        <div className="w-8 h-8 rounded-full bg-white/90 flex items-center justify-center shadow-lg">
                                            <Play className="w-4 h-4 text-black ml-0.5" />
                                        </div>
                                    </button>
                                )}
                            </>
                        ) : displayedAsset.type === 'video' ? (
                            <div className="w-full h-full flex items-center justify-center bg-gradient-to-br from-purple-500/20 to-pink-500/20">
                                <Film className="w-8 h-8 text-foreground-muted" />
                            </div>
                        ) : (
                            <div className="w-full h-full flex items-center justify-center bg-gradient-to-br from-blue-500/20 to-cyan-500/20">
                                <ImageIcon className="w-8 h-8 text-foreground-muted" />
                            </div>
                        )}
                        {displayedAsset.type === 'video' && displayedAsset.duration && !isPlayingVideo && (
                            <span className="absolute top-1 right-1 px-1 py-0.5 text-[9px] font-medium rounded bg-black/70 text-white z-[3]">
                                {Math.floor(displayedAsset.duration / 60)}:{String(Math.floor(displayedAsset.duration % 60)).padStart(2, '0')}
                            </span>
                        )}
                        <div className="absolute bottom-1 left-1 flex gap-1">
                            <span className="px-1.5 py-0.5 text-[10px] font-medium rounded bg-black/60 text-white uppercase">
                                {displayedAsset.type === 'video' ? 'VID' : 'IMG'}
                            </span>
                            {displayedAsset.dimensions && (
                                <span className="px-1.5 py-0.5 text-[10px] font-medium rounded bg-black/60 text-white">
                                    {shapeLabel(displayedAsset.dimensions)}
                                </span>
                            )}
                        </div>
                        {displayedAsset.type === 'video' && displayedAsset.driveFileId && !driveAccessToken && (
                            <PortalTooltip text="Connect Drive to preview">
                                <div className="p-1 rounded bg-amber-500/90 text-white cursor-default">
                                    <CloudOff className="w-3 h-3" />
                                </div>
                            </PortalTooltip>
                        )}
                    </div>
                    <div className="flex items-center justify-center gap-1 py-1 px-1 bg-background-secondary border-t border-border shrink-0">
                        <button
                            onClick={onEdit}
                            className="flex-1 px-1.5 py-0.5 rounded text-[10px] font-medium text-foreground-muted hover:text-foreground hover:bg-white/10 transition-colors"
                            title="Edit assets"
                        >
                            Edit
                        </button>
                        <div className="w-px h-3 bg-border" />
                        <button
                            onClick={onClear}
                            className="flex-1 px-1.5 py-0.5 rounded text-[10px] font-medium text-red-400/70 hover:text-red-400 hover:bg-red-500/10 transition-colors"
                            title="Clear assets"
                        >
                            Clear
                        </button>
                    </div>
                </div>
                {hasMultipleAssets && (
                    <span className="absolute -top-2 -right-2 px-1.5 py-0.5 rounded-full bg-accent-primary text-[10px] font-bold">
                        {safeIndex + 1}/{assets.length}
                    </span>
                )}
            </div>
            {hasMultipleAssets && (
                <div className="flex items-center gap-2">
                    <button
                        onClick={() => onSelectIndex((safeIndex - 1 + assets.length) % assets.length)}
                        className="p-1 rounded hover:bg-white/10 transition-colors"
                        title="Previous asset"
                    >
                        <ChevronLeft className="w-4 h-4 text-foreground-muted" />
                    </button>
                    <span className="text-xs text-foreground-muted">
                        {safeIndex + 1} / {assets.length}
                    </span>
                    <button
                        onClick={() => onSelectIndex((safeIndex + 1) % assets.length)}
                        className="p-1 rounded hover:bg-white/10 transition-colors"
                        title="Next asset"
                    >
                        <ChevronRight className="w-4 h-4 text-foreground-muted" />
                    </button>
                </div>
            )}
        </div>
    );
}
