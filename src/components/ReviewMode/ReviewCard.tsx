'use client';

import React, { useState, useMemo, useRef, useEffect } from 'react';
import {
    CheckCircle2,
    MessageSquare,
    AlertCircle,
    ChevronLeft,
    ChevronRight,
    Film,
    Image as ImageIcon,
    Send,
    X,
    Link2,
    Copy,
    Check,
    CloudOff,
} from 'lucide-react';
import { AdRow, CTA_OPTIONS, DEFAULT_AD_TYPES, mergeAdTypes, AD_TYPE_COLORS } from '@/types';
import { isSingleAdType } from '@/types/ad-types';
import { CarouselPairingHint } from '@/components/CarouselPairingHint';
import { MediaStacks } from '@/components/MediaStacks';
import { SingleSizes } from '@/components/SingleSizes';
import { shapeLabel } from '@/lib/meta/multiMedia';
import { safeHttpUrl } from '@/lib/url';
import { COPY_TYPE } from '@/components/copyType';
import { AdPreview } from './AdPreview';
import { ReadyBadge } from '@/components/ReadyBadge';
import { rowIssues } from '@/lib/rowIssues';

/** Copy button with visual feedback. */
function CopyButton({ text }: { text: string }) {
    const [copied, setCopied] = useState(false);
    const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    useEffect(() => () => {
        if (timerRef.current) clearTimeout(timerRef.current);
    }, []);

    const handleCopy = async () => {
        try {
            await navigator.clipboard.writeText(text);
            setCopied(true);
            if (timerRef.current) clearTimeout(timerRef.current);
            timerRef.current = setTimeout(() => setCopied(false), 2000);
        } catch (err) {
            console.warn('Clipboard copy failed:', err);
        }
    };

    return (
        <button
            onClick={handleCopy}
            className="p-1.5 rounded-lg bg-background-tertiary hover:bg-background-secondary text-foreground-muted hover:text-foreground transition-colors flex-shrink-0"
            title="Copy to clipboard"
        >
            {copied ? <Check className="w-4 h-4 text-accent-success" /> : <Copy className="w-4 h-4" />}
        </button>
    );
}

/** Mini preview card for adjacent peek in the ReviewMode carousel. */
export function MiniCard({ row }: { row: AdRow }) {
    const selectedAsset = row.assets[0];
    const isReviewed = row.reviewStatus === 'reviewed';

    return (
        <div className={`w-64 rounded-xl border overflow-hidden bg-background-secondary ${isReviewed ? 'border-accent-success/50' : 'border-border'
            }`}>
            <div className="aspect-[4/3] bg-black">
                {selectedAsset ? (
                    <img
                        src={selectedAsset.permanentThumbnailUrl || selectedAsset.cachedThumbnail || selectedAsset.thumbnailUrl}
                        alt={selectedAsset.name}
                        className="w-full h-full object-contain"
                    />
                ) : (
                    <div className="w-full h-full flex items-center justify-center">
                        <ImageIcon className="w-6 h-6 text-foreground-subtle" />
                    </div>
                )}
            </div>
        </div>
    );
}

interface ReviewCardProps {
    row: AdRow;
    index: number;
    globalSettings?: {
        adTypes?: typeof DEFAULT_AD_TYPES;
    };
    driveAccessToken?: string | null;
}

export function ReviewCard({ row, index, globalSettings, driveAccessToken }: ReviewCardProps) {
    const [rawAssetIndex, setSelectedAssetIndex] = useState(0);
    const [isPlayingVideo, setIsPlayingVideo] = useState(false);
    const selectedAssetIndex = row.assets.length > 0 ? Math.min(rawAssetIndex, row.assets.length - 1) : 0;

    // Reset video playback when switching assets (state adjustment during render)
    const [prevAssetKey, setPrevAssetKey] = useState<string>(`${row.id}:${selectedAssetIndex}`);
    const assetKey = `${row.id}:${selectedAssetIndex}`;
    if (assetKey !== prevAssetKey) {
        setPrevAssetKey(assetKey);
        setIsPlayingVideo(false);
    }

    const selectedAsset = row.assets[selectedAssetIndex] || row.assets[0];
    // A single ad's sizes are picked from the Sizes panel instead
    const hasMultipleAssets = !isSingleAdType(row.adType) && row.assets.length > 1;

    // Carousels publish only Primary Text 1 (the message above all cards)
    const filledPrimaryTexts = (row.adType === 'carousel'
        ? row.slots.primaryTexts.slice(0, 1)
        : row.slots.primaryTexts
    ).filter(Boolean);
    // Carousel headlines render positionally (Card N = Headline N) so the
    // reviewer sees the deck exactly as it will publish, blanks included
    const isCarouselRow = row.adType === 'carousel';
    const displayHeadlines = isCarouselRow
        ? row.slots.headlines.slice(0, row.assets.length)
        : row.slots.headlines.filter(Boolean);
    const filledHeadlineCount = displayHeadlines.filter(Boolean).length;

    const isReviewed = row.reviewStatus === 'reviewed';
    const needsChanges = row.reviewStatus === 'needs_changes';

    const comments = row.comments || [];
    const hasComments = comments.length > 0;
    const lastComment = hasComments ? comments[comments.length - 1] : null;
    const lastCommentFromBuilder = lastComment?.author === 'builder';

    const issues = useMemo(() => rowIssues(row), [row]);
    const panel = 'rounded-xl border border-border bg-background/50 overflow-hidden';
    const panelHead = 'flex items-center gap-1.5 px-3 py-2 border-b border-border bg-background-tertiary text-xs font-semibold uppercase tracking-wider';

    const media = (
        <div className="relative bg-black" style={{ maxHeight: '400px' }}>
            {selectedAsset ? (
                isPlayingVideo && selectedAsset.type === 'video' && selectedAsset.driveFileId && driveAccessToken ? (
                    <div className="relative">
                        <video
                            key={selectedAsset.driveFileId}
                            src={`/api/video-proxy?fileId=${selectedAsset.driveFileId}`}
                            poster={selectedAsset.permanentThumbnailUrl || selectedAsset.cachedThumbnail || selectedAsset.thumbnailUrl}
                            controls
                            autoPlay
                            muted
                            playsInline
                            className="w-full object-contain"
                            style={{ maxHeight: '400px' }}
                        />
                        <button
                            onClick={() => setIsPlayingVideo(false)}
                            className="absolute top-2 right-2 p-1 rounded-full bg-black/70 hover:bg-black/90 text-white transition-colors z-10"
                            title="Stop preview"
                        >
                            <X className="w-4 h-4" />
                        </button>
                    </div>
                ) : (
                    <div className="relative group">
                        {(selectedAsset.permanentThumbnailUrl || selectedAsset.cachedThumbnail || selectedAsset.thumbnailUrl) ? (
                            <img
                                src={selectedAsset.permanentThumbnailUrl || selectedAsset.cachedThumbnail || selectedAsset.thumbnailUrl}
                                alt={selectedAsset.name}
                                className="w-full object-contain"
                                style={{ maxHeight: '400px' }}
                            />
                        ) : selectedAsset.type === 'video' ? (
                            <div className="flex items-center justify-center" style={{ height: '300px' }}>
                                <Film className="w-12 h-12 text-foreground-subtle" />
                            </div>
                        ) : (
                            <div className="flex items-center justify-center" style={{ height: '300px' }}>
                                <ImageIcon className="w-12 h-12 text-foreground-subtle" />
                            </div>
                        )}
                        {selectedAsset.type === 'video' && selectedAsset.driveFileId && driveAccessToken && (
                            <button
                                onClick={() => setIsPlayingVideo(true)}
                                className="absolute inset-0 flex items-center justify-center bg-black/20 opacity-0 group-hover:opacity-100 transition-opacity"
                                title="Play video"
                            >
                                <div className="w-14 h-14 rounded-full bg-white/90 flex items-center justify-center shadow-lg">
                                    <Film className="w-7 h-7 text-black" />
                                </div>
                            </button>
                        )}
                        {selectedAsset.type === 'video' && selectedAsset.driveFileId && !driveAccessToken && (
                            <div className="group/nudge absolute bottom-3 left-1/2 -translate-x-1/2 flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-amber-500/90 backdrop-blur-sm text-white text-xs font-medium z-[3] cursor-default shadow-lg">
                                <CloudOff className="w-3.5 h-3.5" />
                                Connect Drive to preview
                                <span className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 px-2 py-1 rounded bg-black/90 text-white text-[10px] whitespace-nowrap opacity-0 group-hover/nudge:opacity-100 transition-opacity pointer-events-none">
                                    Go to Settings → Connections
                                </span>
                            </div>
                        )}
                    </div>
                )
            ) : (
                <div className="flex items-center justify-center" style={{ height: '200px' }}>
                    <ImageIcon className="w-12 h-12 text-foreground-subtle" />
                </div>
            )}
        </div>
    );

    return (
        <div
            className={`rounded-xl border-[3px] overflow-hidden bg-background-secondary shadow-xl ${isReviewed
                ? 'border-accent-success'
                : lastCommentFromBuilder
                    ? 'border-purple-500 ring-2 ring-purple-500/30'
                    : needsChanges
                        ? 'border-amber-500'
                        : 'border-border'
                }`}
        >
            {/* === Zone 1: Header Bar === */}
            <div className="flex items-center justify-between px-4 py-2 bg-background-tertiary border-b border-border">
                {(() => {
                    const adTypesConfig = mergeAdTypes(globalSettings?.adTypes);
                    const currentTypeIndex = adTypesConfig.findIndex(t => t.id === row.adType);
                    const currentType = currentTypeIndex >= 0 ? adTypesConfig[currentTypeIndex] : null;
                    const displayName = currentType?.displayName || (row.adType ? 'Unknown' : 'No Type');

                    const bgColors = [
                        'bg-blue-500/90', 'bg-emerald-500/90', 'bg-purple-500/90', 'bg-pink-500/90',
                        'bg-amber-500/90', 'bg-cyan-500/90', 'bg-rose-500/90', 'bg-indigo-500/90',
                    ];
                    const bgClass = currentType
                        ? bgColors[Math.max(AD_TYPE_COLORS.findIndex(c => c.id === currentType.color), 0)]
                        : 'bg-gray-500/90';

                    return (
                        <span className="flex items-center gap-1.5">
                            <span className={`px-2.5 py-1 rounded-full text-xs font-medium flex items-center gap-1.5 ${bgClass} text-white`}>
                                {selectedAsset?.type === 'video' ? <Film className="w-3 h-3" /> : <ImageIcon className="w-3 h-3" />}
                                {displayName}
                            </span>
                            {row.adType === 'carousel' && <CarouselPairingHint />}
                        </span>
                    );
                })()}

                <div className="flex items-center gap-2">
                    {selectedAsset?.type === 'video' && selectedAsset.duration && (
                        <span className="px-2 py-0.5 rounded bg-foreground-subtle/20 text-foreground-muted text-xs font-medium">
                            {Math.floor(selectedAsset.duration / 60)}:{String(Math.floor(selectedAsset.duration % 60)).padStart(2, '0')}
                        </span>
                    )}
                    {shapeLabel(selectedAsset?.dimensions) && (
                        <span className="px-2 py-0.5 rounded bg-foreground-subtle/20 text-foreground-muted text-xs">
                            {shapeLabel(selectedAsset?.dimensions)}
                        </span>
                    )}
                </div>
            </div>

            <div className="xl:grid xl:grid-cols-[minmax(0,26rem)_minmax(0,1fr)]">
                <div className="p-4 space-y-3 bg-background/60 border-b xl:border-b-0 xl:border-r border-border">
                    <div className="max-w-md mx-auto xl:max-w-none">
                        <AdPreview key={row.id} row={row} assetIndex={selectedAssetIndex} media={media} />
                    </div>

                    {hasMultipleAssets && (
                        <div className="flex items-center justify-center gap-1">
                            <button
                                onClick={() => setSelectedAssetIndex((prev) => (prev - 1 + row.assets.length) % row.assets.length)}
                                className="p-1 rounded hover:bg-white/10 transition-colors"
                                title={isCarouselRow ? 'Previous card' : 'Previous asset'}
                                aria-label={isCarouselRow ? 'Previous card' : 'Previous asset'}
                            >
                                <ChevronLeft className="w-4 h-4 text-foreground-muted" />
                            </button>
                            <span className="text-xs text-foreground-muted tabular-nums min-w-[4rem] text-center">
                                {isCarouselRow ? 'Card ' : ''}{selectedAssetIndex + 1} / {row.assets.length}
                            </span>
                            <button
                                onClick={() => setSelectedAssetIndex((prev) => (prev + 1) % row.assets.length)}
                                className="p-1 rounded hover:bg-white/10 transition-colors"
                                title={isCarouselRow ? 'Next card' : 'Next asset'}
                                aria-label={isCarouselRow ? 'Next card' : 'Next asset'}
                            >
                                <ChevronRight className="w-4 h-4 text-foreground-muted" />
                            </button>
                        </div>
                    )}

                    {row.adType === 'multi_media' && row.assets.length > 0 && (
                        <div className="px-3 py-3 rounded-lg bg-background-tertiary border border-border">
                            <MediaStacks
                                assets={row.assets}
                                size="lg"
                                selectedIndex={selectedAssetIndex}
                                onSelect={(i) => { setSelectedAssetIndex(i); setIsPlayingVideo(false); }}
                            />
                        </div>
                    )}

                    {isSingleAdType(row.adType) && row.assets.length > 1 && (
                        <div className="px-3 py-3 rounded-lg bg-background-tertiary border border-border">
                            <SingleSizes
                                assets={row.assets}
                                size="lg"
                                selectedIndex={selectedAssetIndex}
                                onSelect={(i) => { setSelectedAssetIndex(i); setIsPlayingVideo(false); }}
                            />
                        </div>
                    )}
                </div>

                <div className="min-w-0">
                    {/* === Zone 3: Info Bar === */}
                    <div className="flex items-center justify-between px-4 py-2.5 bg-background-tertiary border-b border-border">
                        <div className="flex items-center gap-2 min-w-0 flex-1">
                            <span className="w-7 h-7 flex items-center justify-center rounded-md bg-foreground-subtle/20 text-foreground-muted text-xs font-bold flex-shrink-0">
                                {String(index + 1).padStart(2, '0')}
                            </span>
                            <h3 className="text-sm font-semibold text-foreground truncate">
                                {row.angleName || 'Untitled'}
                            </h3>
                        </div>

                        <div className="flex items-center gap-1.5 flex-shrink-0">
                            {row.lastPublishedAt ? (
                                <span className="group relative flex items-center gap-1 px-2 py-1 rounded-full bg-blue-500/90 text-white text-[11px] font-medium">
                                    <Send className="w-3 h-3" />
                                    Published
                                    <span className="absolute bottom-full right-0 mb-2 px-2 py-1 rounded bg-black/90 text-white text-xs whitespace-nowrap opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none">
                                        Sent to Meta on {new Date(row.lastPublishedAt).toLocaleDateString()}
                                    </span>
                                </span>
                            ) : isReviewed ? (
                                <span className="group relative flex items-center gap-1 px-2 py-1 rounded-full bg-accent-success/90 text-white text-[11px] font-medium">
                                    <CheckCircle2 className="w-3 h-3" />
                                    Approved
                                    {row.approvedAt && (
                                        <span className="absolute bottom-full right-0 mb-2 px-2 py-1 rounded bg-black/90 text-white text-xs whitespace-nowrap opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none">
                                            Approved on {new Date(row.approvedAt).toLocaleDateString()}
                                        </span>
                                    )}
                                </span>
                            ) : null}
                            {lastCommentFromBuilder && !isReviewed && (
                                <span className="flex items-center gap-1 px-2 py-1 rounded-full bg-purple-500/90 text-white text-[11px] font-medium animate-pulse">
                                    <MessageSquare className="w-3 h-3" />
                                    Response
                                </span>
                            )}
                            {needsChanges && !lastCommentFromBuilder && (
                                <span className="flex items-center gap-1 px-2 py-1 rounded-full bg-amber-500/90 text-white text-[11px] font-medium">
                                    <AlertCircle className="w-3 h-3" />
                                    Changes
                                </span>
                            )}
                            <ReadyBadge issues={issues} size="sm" />
                        </div>
                    </div>

                    {/* Generated Ad Name */}
                    <div className="px-4 py-2 border-b border-border flex items-center gap-2 min-w-0 text-xs">
                        <span className="shrink-0 text-foreground-subtle">Ad name</span>
                        <span
                            title={row.generatedAdName || undefined}
                            className={`truncate flex-1 min-w-0 ${row.generatedAdName ? 'font-mono text-foreground' : 'italic text-amber-300'}`}
                        >
                            {row.generatedAdName || 'Not named yet'}
                        </span>
                        {row.generatedAdName && <CopyButton text={row.generatedAdName} />}
                    </div>

                    {/* Destination URL + CTA — top-of-card QC bar above copy options */}
                    <div className="px-4 py-2.5 border-b border-border bg-background-tertiary/40 flex flex-wrap items-center justify-between gap-3 text-xs">
                        <div className="flex items-center gap-2 min-w-0 flex-1">
                            <Link2 className="w-3.5 h-3.5 shrink-0 text-foreground-subtle" />
                            <span className="shrink-0 text-foreground-subtle uppercase tracking-wider font-semibold text-[10px]">URL</span>
                            {(() => {
                                const rawUrl = row.slots.destinationUrl?.trim();
                                const validUrl = safeHttpUrl(rawUrl);
                                if (validUrl) {
                                    return (
                                        <>
                                            <a
                                                href={validUrl}
                                                target="_blank"
                                                rel="noopener noreferrer"
                                                title={validUrl}
                                                className="text-sm text-accent-primary hover:underline truncate min-w-0"
                                            >
                                                {rawUrl}
                                            </a>
                                            <CopyButton text={validUrl} />
                                        </>
                                    );
                                }
                                if (rawUrl) {
                                    return (
                                        <span className="text-amber-300 font-medium truncate" title={rawUrl}>
                                            Invalid URL ({rawUrl})
                                        </span>
                                    );
                                }
                                return <span className="text-amber-300 italic font-medium">Missing destination URL</span>;
                            })()}
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                            <span className="text-foreground-subtle uppercase tracking-wider font-semibold text-[10px]">CTA</span>
                            <span className="px-2.5 py-0.5 rounded-full border border-cyan-500/40 bg-cyan-500/15 text-cyan-200 text-xs font-semibold">
                                {CTA_OPTIONS.find(c => c.id === (row.callToAction || 'LEARN_MORE'))?.label || 'Learn More'}
                            </span>
                        </div>
                    </div>

                    {/* Copy Section */}
                    <div className="p-5 space-y-4">
                        <div className="grid grid-cols-2 gap-4">
                            {/* Primary Texts */}
                            <div className={panel}>
                                <h4 className={`${panelHead} ${COPY_TYPE.primary_text.text}`}>
                                    Primary Text <span className="ml-auto text-foreground-subtle tabular-nums">{filledPrimaryTexts.length}</span>
                                </h4>
                                <div className="space-y-2 p-3">
                                    {filledPrimaryTexts.length > 0 ? (
                                        filledPrimaryTexts.map((slot, idx) => (
                                            <div
                                                key={idx}
                                                className={`p-2 rounded-lg bg-background-tertiary/50 border ${COPY_TYPE.primary_text.border}`}
                                            >
                                                <span className="text-xs text-foreground-muted font-medium">{idx + 1}.</span>
                                                <p className="text-sm text-foreground leading-relaxed mt-0.5 whitespace-pre-wrap">
                                                    {slot?.isCustomized ? slot.localText : slot?.masterItem.text}
                                                </p>
                                            </div>
                                        ))
                                    ) : (
                                        <p className="text-xs text-foreground-muted italic">No primary texts</p>
                                    )}
                                </div>
                            </div>

                            {/* Headlines */}
                            <div className={panel}>
                                <h4 className={`${panelHead} ${COPY_TYPE.headline.text}`}>
                                    Headlines <span className="ml-auto text-foreground-subtle tabular-nums">{filledHeadlineCount}</span>
                                </h4>
                                <div className="space-y-2 p-3">
                                    {displayHeadlines.length > 0 ? (
                                        displayHeadlines.map((slot, idx) => (
                                            <div
                                                key={idx}
                                                className={`p-2 rounded-lg bg-background-tertiary/50 border ${COPY_TYPE.headline.border}`}
                                            >
                                                <span className="text-xs text-foreground-muted font-medium">
                                                    {isCarouselRow ? `Card ${idx + 1}.` : `${idx + 1}.`}
                                                </span>
                                                {slot ? (
                                                    <p className="text-sm text-foreground font-medium mt-0.5">
                                                        {slot.isCustomized ? slot.localText : slot.masterItem.text}
                                                    </p>
                                                ) : (
                                                    <p className="text-sm text-foreground-muted italic mt-0.5">No headline</p>
                                                )}
                                            </div>
                                        ))
                                    ) : (
                                        <p className="text-xs text-foreground-muted italic">No headlines</p>
                                    )}
                                </div>
                            </div>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    );
}
