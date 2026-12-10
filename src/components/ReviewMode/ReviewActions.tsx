'use client';

import React, { useEffect, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, MessageSquare, Send } from 'lucide-react';
import type { AdComment, AdRow } from '@/types';

interface ReviewActionsProps {
    row: AdRow;
    onUpdateRow: (rowId: string, updates: Partial<AdRow>) => void;
    userName?: string;
    /** Disable global A/C keyboard shortcuts while a modal (PublishWizard / Settings) is open. */
    shortcutsDisabled?: boolean;
}

const typing = (t: EventTarget | null) =>
    !!(t as HTMLElement | null)?.closest?.('input, textarea, select, [contenteditable="true"], [role="menu"]');

/**
 * The review decision for the ad on screen, in the Review header beside
 * the stepper: Request changes (feedback thread in a popover) and Approve.
 * A approves, C opens feedback; both are ignored while typing or when a modal is open.
 */
export function ReviewActions({ row, onUpdateRow, userName, shortcutsDisabled = false }: ReviewActionsProps) {
    const [open, setOpen] = useState(false);
    const [text, setText] = useState('');
    const [prevRowId, setPrevRowId] = useState(row.id);
    if (prevRowId !== row.id) {
        setPrevRowId(row.id);
        setOpen(false);
        setText('');
    }
    const inputRef = useRef<HTMLInputElement>(null);
    const boxRef = useRef<HTMLDivElement>(null);

    const comments = row.comments || [];
    const last = comments[comments.length - 1];
    const isReviewed = row.reviewStatus === 'reviewed';
    const needsChanges = row.reviewStatus === 'needs_changes';
    const builderReplied = last?.author === 'builder' && !isReviewed;
    const published = !!row.lastPublishedAt;

    const openFeedback = () => {
        setOpen(true);
        setTimeout(() => inputRef.current?.focus(), 0);
    };
    const toggleApproved = () => {
        if (published && isReviewed) return;
        onUpdateRow(row.id, {
            reviewStatus: isReviewed ? 'pending' : 'reviewed',
            approvedAt: isReviewed ? undefined : new Date().toISOString(),
        });
    };
    const send = () => {
        if (!text.trim()) return;
        const comment: AdComment = {
            id: crypto.randomUUID(),
            text: text.trim(),
            author: 'reviewer',
            authorName: userName || 'Reviewer',
            createdAt: new Date(),
        };
        onUpdateRow(row.id, { comments: [...comments, comment], reviewStatus: 'needs_changes' });
        setText('');
    };

    // Shortcuts and click-outside, always calling this render's handlers
    const handlers = useRef({ toggleApproved, openFeedback, shortcutsDisabled });
    useEffect(() => { handlers.current = { toggleApproved, openFeedback, shortcutsDisabled }; });
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if (handlers.current.shortcutsDisabled) return;
            if (e.key === 'Escape') { setOpen(false); return; }
            if (e.metaKey || e.ctrlKey || e.altKey || typing(e.target)) return;
            // Don't fire A while focus is inside the open feedback popover
            if ((e.key === 'a' || e.key === 'A') && boxRef.current?.contains(e.target as Node)) return;
            if (e.key === 'a' || e.key === 'A') { e.preventDefault(); handlers.current.toggleApproved(); }
            if (e.key === 'c' || e.key === 'C') { e.preventDefault(); handlers.current.openFeedback(); }
        };
        const onDown = (e: MouseEvent) => {
            if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false);
        };
        window.addEventListener('keydown', onKey);
        window.addEventListener('mousedown', onDown);
        return () => {
            window.removeEventListener('keydown', onKey);
            window.removeEventListener('mousedown', onDown);
        };
    }, []);

    const thread = comments.length > 0 && (
        <div className="space-y-2 max-h-72 overflow-y-auto">
            {comments.map(c => (
                <div
                    key={c.id}
                    className={`px-3 py-2 rounded-lg text-sm ${c.author === 'builder'
                        ? 'bg-accent-primary/10 border border-accent-primary/30'
                        : 'bg-amber-500/10 border border-amber-500/30'}`}
                >
                    <span className={`font-medium mr-2 ${c.author === 'builder' ? 'text-accent-primary' : 'text-amber-400'}`}>
                        {c.authorName || (c.author === 'builder' ? 'Builder' : 'Reviewer')}
                    </span>
                    {(() => {
                        const d = c.createdAt ? new Date(c.createdAt) : null;
                        return d && !Number.isNaN(d.getTime()) ? (
                            <span className="text-xs text-foreground-subtle">{d.toLocaleDateString()}</span>
                        ) : null;
                    })()}
                    <p className="text-foreground mt-0.5">{c.text}</p>
                </div>
            ))}
        </div>
    );
    const clearAll = comments.length > 0 && (
        <button
            onClick={() => onUpdateRow(row.id, { comments: [], reviewStatus: 'pending' })}
            className="text-xs text-foreground-subtle hover:text-foreground"
        >
            Clear all comments
        </button>
    );
    const compose = (
        <div className="flex flex-1 gap-2 min-w-0">
            <input
                ref={inputRef}
                type="text"
                value={text}
                onChange={e => setText(e.target.value)}
                onKeyDown={e => e.key === 'Enter' && send()}
                placeholder="What should change? Enter sends"
                className="flex-1 min-w-0 h-9 px-3 text-sm bg-background border border-border-hover rounded-lg focus:outline-none focus:border-amber-500 placeholder:text-foreground-subtle"
            />
            <button
                onClick={send}
                disabled={!text.trim()}
                title="Send (Enter)"
                className="h-9 px-3 rounded-lg bg-amber-500 text-black disabled:opacity-40 hover:bg-amber-400 transition-colors"
            >
                <Send className="w-4 h-4" />
            </button>
        </div>
    );
    const publishedLabel = row.lastPublishedAt
        ? `Published ${new Date(row.lastPublishedAt).toLocaleDateString()}`
        : 'Published to Meta';
    // Quiet outline status badge (distinct from the interactive Publish / Republish button beside it)
    const approve = published && isReviewed ? (
        <span
            title={publishedLabel}
            className="shrink-0 h-9 flex items-center gap-1.5 px-3 rounded-lg border border-blue-400/50 bg-blue-500/15 text-blue-200 text-sm font-medium select-none"
        >
            <Send className="w-3.5 h-3.5" />
            Published
        </span>
    ) : (
        <button
            onClick={toggleApproved}
            title={isReviewed ? 'Click to undo (A)' : 'Approve and go to the next ad (A)'}
            className={`shrink-0 h-9 flex items-center gap-1.5 px-3.5 rounded-lg text-sm font-semibold transition-colors ${isReviewed
                ? 'border border-emerald-400/60 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25'
                : 'bg-emerald-500 text-black hover:bg-emerald-400'}`}
        >
            <CheckCircle2 className="w-4 h-4" />
            {isReviewed ? 'Approved' : published ? 'Re-approve' : 'Approve'}
        </button>
    );

    return (
        <div className="flex items-center gap-2">
            <div ref={boxRef} className="relative">
                <button
                    onClick={() => (open ? setOpen(false) : openFeedback())}
                    aria-expanded={open}
                    title="Feedback for the builder (C)"
                    className={`h-9 flex items-center gap-1.5 px-3 rounded-lg border text-sm font-medium transition-colors ${builderReplied
                        ? 'border-purple-400/70 bg-purple-500/20 text-purple-100'
                        : needsChanges || open
                            ? 'border-amber-400/70 bg-amber-500/20 text-amber-100'
                            : 'border-amber-500/50 text-amber-200 hover:bg-amber-500/10'}`}
                >
                    {builderReplied ? <MessageSquare className="w-4 h-4" /> : <AlertCircle className="w-4 h-4" />}
                    {builderReplied ? 'Builder replied' : needsChanges ? 'Changes requested' : 'Request changes'}
                    {comments.length > 0 && (
                        <span className={`min-w-5 px-1.5 rounded-full text-[11px] tabular-nums ${builderReplied ? 'bg-purple-400 text-black' : 'bg-amber-400/25 text-amber-100'}`}>
                            {comments.length}
                        </span>
                    )}
                </button>
                {open && (
                    <div className="absolute left-0 sm:left-auto sm:right-0 top-full mt-2 z-40 w-[26rem] max-w-[calc(100vw-2rem)] rounded-xl border border-border-hover bg-background-secondary shadow-2xl p-3 space-y-2">
                        {thread}
                        {compose}
                        {clearAll}
                    </div>
                )}
            </div>
            {approve}
        </div>
    );
}
