'use client';

import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Check, ChevronDown, ArrowRight } from 'lucide-react';
import type { RowIssue, RowIssueField } from '@/lib/rowIssues';

/**
 * One small badge for what still stops an ad from publishing: "Ready", or
 * "N to fix" that opens the list (each item jumps to its field when the
 * caller can). Used beside the ad name in Build and Review.
 */
export function ReadyBadge({ issues, onJump, size = 'md' }: {
    issues: RowIssue[];
    onJump?: (field: RowIssueField) => void;
    size?: 'sm' | 'md';
}) {
    const [open, setOpen] = useState(false);
    const isOpen = open && issues.length > 0;
    const ref = useRef<HTMLDivElement>(null);

    useEffect(() => {
        if (!isOpen) return;
        const onDown = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
        const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
        document.addEventListener('mousedown', onDown);
        document.addEventListener('keydown', onKey);
        return () => {
            document.removeEventListener('mousedown', onDown);
            document.removeEventListener('keydown', onKey);
        };
    }, [isOpen]);

    const pad = size === 'sm' ? 'px-2 py-0.5 text-[11px]' : 'px-2.5 py-1 text-xs';
    if (issues.length === 0) {
        return (
            <span className={`shrink-0 flex items-center gap-1 rounded-full border border-emerald-500/45 bg-emerald-500/10 text-emerald-400 font-semibold whitespace-nowrap ${pad}`}>
                <Check className="w-3 h-3" /> Ready
            </span>
        );
    }
    return (
        <div ref={ref} className="relative shrink-0">
            <button
                onClick={() => setOpen(o => !o)}
                aria-haspopup="menu"
                aria-expanded={isOpen}
                title={issues.map(i => i.text).join(' · ')}
                className={`flex items-center gap-1 rounded-full border border-amber-500/50 bg-amber-500/10 text-amber-300 font-semibold whitespace-nowrap hover:bg-amber-500/20 transition-colors ${pad}`}
            >
                <AlertTriangle className="w-3 h-3" /> {issues.length} to fix <ChevronDown className="w-3 h-3" />
            </button>
            {isOpen && (
                <div role="menu" className="absolute z-40 right-0 top-full mt-1.5 w-64 p-1 rounded-lg border border-border-hover bg-surface-tertiary shadow-2xl">
                    {issues.map(issue => (
                        <button
                            key={issue.field + issue.text}
                            role="menuitem"
                            onClick={() => { setOpen(false); onJump?.(issue.field); }}
                            className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md text-left text-sm text-foreground ${onJump ? 'hover:bg-background-secondary cursor-pointer' : 'cursor-default'}`}
                        >
                            <span>{issue.text}</span>
                            {onJump && <ArrowRight className="w-3.5 h-3.5 shrink-0 text-foreground-subtle" />}
                        </button>
                    ))}
                </div>
            )}
        </div>
    );
}
