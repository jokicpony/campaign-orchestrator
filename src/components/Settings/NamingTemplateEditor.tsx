'use client';

import React, { useState } from 'react';
import { NamingConventionTemplate, NamingToken } from '@/types';
import { X, Plus, GripVertical, Trash2, ChevronDown, ChevronUp } from 'lucide-react';

export interface AutoSourceOption {
    value: NonNullable<NamingToken['autoSource']>;
    label: string;
}

interface NamingTemplateEditorProps {
    title: string;
    subtitle: string;
    templates: NamingConventionTemplate[];
    defaultTemplateId?: string;
    fallbackTemplate: NamingConventionTemplate;
    newTemplatePrefix: string;
    autoSources: readonly AutoSourceOption[];
    defaultAutoSource: NonNullable<NamingToken['autoSource']>;
    onTemplatesChange: (templates: NamingConventionTemplate[]) => void;
    onDefaultTemplateChange: (id: string | undefined) => void;
    previewAutoToken?: (token: NamingToken) => string;
    headerExtra?: React.ReactNode;
}

const TOKEN_TYPES = [
    { value: 'dropdown', label: 'Dropdown' },
    { value: 'text', label: 'Free Text' },
    { value: 'auto', label: 'Auto' },
] as const;

const SEPARATORS = [
    { value: '_', label: 'Underscore (_)' },
    { value: '-', label: 'Dash (-)' },
    { value: '.', label: 'Dot (.)' },
    { value: ' ', label: 'Space' },
] as const;

/**
 * Shared token-based naming convention editor used by both Ad Naming
 * (NamingSettings) and Campaign Naming (CampaignNamingSettings).
 */
export function NamingTemplateEditor({
    title,
    subtitle,
    templates,
    defaultTemplateId,
    fallbackTemplate,
    newTemplatePrefix,
    autoSources,
    defaultAutoSource,
    onTemplatesChange,
    onDefaultTemplateChange,
    previewAutoToken,
    headerExtra,
}: NamingTemplateEditorProps) {
    const [expandedTemplateId, setExpandedTemplateId] = useState<string | null>(
        templates.length > 0 ? templates[0].id : null
    );
    const [newOptionValue, setNewOptionValue] = useState<Record<string, string>>({});
    const [dragToken, setDragToken] = useState<{ templateId: string; tokenIndex: number } | null>(null);
    const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);

    const updateTemplate = (templateId: string, updates: Partial<NamingConventionTemplate>) => {
        onTemplatesChange(templates.map(t => (t.id === templateId ? { ...t, ...updates } : t)));
    };

    const handleMoveToken = (templateId: string, fromIndex: number, toIndex: number) => {
        if (fromIndex === toIndex) return;
        const template = templates.find(t => t.id === templateId);
        if (!template) return;
        const tokens = [...template.tokens];
        const [moved] = tokens.splice(fromIndex, 1);
        tokens.splice(toIndex, 0, moved);
        updateTemplate(templateId, { tokens });
    };

    const handleAddTemplate = () => {
        const newTemplate: NamingConventionTemplate = {
            id: crypto.randomUUID(),
            name: `${newTemplatePrefix} ${templates.length + 1}`,
            separator: '_',
            tokens: [
                { id: crypto.randomUUID(), label: 'Product', key: 'product', type: 'dropdown', options: [], required: true },
            ],
        };
        onTemplatesChange([...templates, newTemplate]);
        setExpandedTemplateId(newTemplate.id);
    };

    const handleDeleteTemplate = (templateId: string) => {
        const remaining = templates.filter(t => t.id !== templateId);
        onTemplatesChange(
            remaining.length > 0 ? remaining : [{ ...fallbackTemplate, id: crypto.randomUUID() }]
        );
        if (defaultTemplateId === templateId) {
            onDefaultTemplateChange(undefined);
        }
    };

    const handleAddToken = (templateId: string) => {
        const template = templates.find(t => t.id === templateId);
        if (!template) return;
        const newToken: NamingToken = {
            id: crypto.randomUUID(),
            label: 'New Token',
            key: `token_${template.tokens.length + 1}`,
            type: 'text',
            required: false,
        };
        updateTemplate(templateId, { tokens: [...template.tokens, newToken] });
    };

    const handleDeleteToken = (templateId: string, tokenId: string) => {
        const template = templates.find(t => t.id === templateId);
        if (!template) return;
        updateTemplate(templateId, { tokens: template.tokens.filter(tok => tok.id !== tokenId) });
    };

    const handleUpdateToken = (templateId: string, tokenId: string, updates: Partial<NamingToken>) => {
        const template = templates.find(t => t.id === templateId);
        if (!template) return;
        updateTemplate(templateId, {
            tokens: template.tokens.map(tok => (tok.id === tokenId ? { ...tok, ...updates } : tok)),
        });
    };

    const handleAddOption = (templateId: string, tokenId: string) => {
        const key = `${templateId}-${tokenId}`;
        const value = newOptionValue[key]?.trim();
        if (!value) return;

        const token = templates.find(t => t.id === templateId)?.tokens.find(tok => tok.id === tokenId);
        if (!token) return;

        const currentOptions = token.options || [];
        if (!currentOptions.includes(value)) {
            handleUpdateToken(templateId, tokenId, { options: [...currentOptions, value] });
        }
        setNewOptionValue(prev => ({ ...prev, [key]: '' }));
    };

    const handleRemoveOption = (templateId: string, tokenId: string, option: string) => {
        const token = templates.find(t => t.id === templateId)?.tokens.find(tok => tok.id === tokenId);
        if (!token?.options) return;
        handleUpdateToken(templateId, tokenId, { options: token.options.filter(o => o !== option) });
    };

    const generatePreview = (template: NamingConventionTemplate): string =>
        template.tokens.map(tok => {
            if (tok.type === 'auto') {
                return previewAutoToken ? previewAutoToken(tok) : `[${tok.autoSource || tok.label}]`;
            }
            if (tok.type === 'dropdown' && tok.options && tok.options.length > 0) {
                return tok.options[0];
            }
            return `{${tok.label}}`;
        }).join(template.separator);

    return (
        <div className="space-y-6">
            <div>
                <h3 className="text-lg font-semibold text-foreground mb-1">{title}</h3>
                <p className="text-sm text-foreground-muted">{subtitle}</p>
            </div>

            {headerExtra}

            <div className="space-y-3">
                {templates.map(template => (
                    <div
                        key={template.id}
                        className="bg-background-tertiary border border-border rounded-lg overflow-hidden"
                    >
                        <div
                            className="flex items-center gap-3 p-3 cursor-pointer hover:bg-background-secondary transition-colors"
                            onClick={() => setExpandedTemplateId(expandedTemplateId === template.id ? null : template.id)}
                        >
                            <GripVertical className="w-4 h-4 text-foreground-subtle" />
                            <div className="flex-1 min-w-0">
                                <input
                                    type="text"
                                    value={template.name}
                                    onChange={(e) => {
                                        e.stopPropagation();
                                        updateTemplate(template.id, { name: e.target.value });
                                    }}
                                    onClick={(e) => e.stopPropagation()}
                                    className="bg-transparent border-none text-sm font-medium text-foreground focus:outline-none focus:ring-1 focus:ring-accent-primary rounded px-1 -ml-1"
                                />
                                <p className="text-xs text-foreground-subtle font-mono mt-0.5 truncate">
                                    {generatePreview(template)}
                                </p>
                            </div>
                            <button
                                onClick={(e) => {
                                    e.stopPropagation();
                                    onDefaultTemplateChange(template.id);
                                }}
                                className={`px-2 py-1 text-xs rounded-full transition-colors ${defaultTemplateId === template.id
                                    ? 'bg-accent-primary/20 text-accent-primary border border-accent-primary'
                                    : 'bg-background text-foreground-muted border border-border hover:border-accent-primary'
                                    }`}
                            >
                                {defaultTemplateId === template.id ? 'Default' : 'Set Default'}
                            </button>
                            {templates.length > 1 && (
                                <button
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        handleDeleteTemplate(template.id);
                                    }}
                                    className="p-1.5 rounded text-foreground-muted hover:text-accent-error hover:bg-accent-error/10 transition-colors"
                                >
                                    <Trash2 className="w-4 h-4" />
                                </button>
                            )}
                            {expandedTemplateId === template.id ? (
                                <ChevronUp className="w-4 h-4 text-foreground-subtle" />
                            ) : (
                                <ChevronDown className="w-4 h-4 text-foreground-subtle" />
                            )}
                        </div>

                        {expandedTemplateId === template.id && (
                            <div className="border-t border-border p-4 space-y-4">
                                <div>
                                    <label className="text-xs font-medium text-foreground-subtle uppercase tracking-wide mb-1 block">
                                        Separator
                                    </label>
                                    <select
                                        value={template.separator}
                                        onChange={(e) => updateTemplate(template.id, { separator: e.target.value })}
                                        className="w-full px-3 py-2 bg-background border border-border rounded-lg text-sm text-foreground focus:outline-none focus:border-accent-primary"
                                    >
                                        {SEPARATORS.map(sep => (
                                            <option key={sep.value} value={sep.value}>{sep.label}</option>
                                        ))}
                                    </select>
                                </div>

                                <div>
                                    <div className="flex items-center justify-between mb-2">
                                        <label className="text-xs font-medium text-foreground-subtle uppercase tracking-wide">
                                            Tokens
                                        </label>
                                        <button
                                            onClick={() => handleAddToken(template.id)}
                                            className="flex items-center gap-1 px-2 py-1 text-xs text-accent-primary hover:bg-accent-primary/10 rounded transition-colors"
                                        >
                                            <Plus className="w-3 h-3" /> Add Token
                                        </button>
                                    </div>

                                    <div className="space-y-3">
                                        {template.tokens.map((token, idx) => (
                                            <div
                                                key={token.id}
                                                draggable
                                                onDragStart={(e) => {
                                                    setDragToken({ templateId: template.id, tokenIndex: idx });
                                                    e.dataTransfer.effectAllowed = 'move';
                                                    if (e.currentTarget instanceof HTMLElement) {
                                                        e.currentTarget.style.opacity = '0.5';
                                                    }
                                                }}
                                                onDragEnd={(e) => {
                                                    if (e.currentTarget instanceof HTMLElement) {
                                                        e.currentTarget.style.opacity = '1';
                                                    }
                                                    setDragToken(null);
                                                    setDragOverIndex(null);
                                                }}
                                                onDragOver={(e) => {
                                                    e.preventDefault();
                                                    e.dataTransfer.dropEffect = 'move';
                                                    if (dragToken?.templateId === template.id) {
                                                        setDragOverIndex(idx);
                                                    }
                                                }}
                                                onDragLeave={() => setDragOverIndex(null)}
                                                onDrop={(e) => {
                                                    e.preventDefault();
                                                    if (dragToken?.templateId === template.id) {
                                                        handleMoveToken(template.id, dragToken.tokenIndex, idx);
                                                    }
                                                    setDragToken(null);
                                                    setDragOverIndex(null);
                                                }}
                                                className={`p-3 bg-background rounded-lg border transition-colors ${dragOverIndex === idx && dragToken?.templateId === template.id
                                                    ? 'border-accent-primary border-2'
                                                    : 'border-border'
                                                    }`}
                                            >
                                                <div className="flex items-start gap-3">
                                                    <div className="flex items-center gap-1 mt-2 cursor-grab active:cursor-grabbing">
                                                        <GripVertical className="w-4 h-4 text-foreground-subtle hover:text-foreground-muted transition-colors" />
                                                        <span className="text-xs text-foreground-subtle font-mono">{idx + 1}.</span>
                                                    </div>
                                                    <div className="flex-1 space-y-2">
                                                        <div className="grid grid-cols-2 gap-2">
                                                            <input
                                                                type="text"
                                                                value={token.label}
                                                                onChange={(e) => handleUpdateToken(template.id, token.id, {
                                                                    label: e.target.value,
                                                                    key: e.target.value.toLowerCase().replace(/\s+/g, '_'),
                                                                })}
                                                                placeholder="Label"
                                                                className="px-2 py-1.5 text-sm bg-background-tertiary border border-border rounded focus:outline-none focus:border-accent-primary"
                                                            />
                                                            <select
                                                                value={token.type}
                                                                onChange={(e) => handleUpdateToken(template.id, token.id, {
                                                                    type: e.target.value as NamingToken['type'],
                                                                })}
                                                                className="px-2 py-1.5 text-sm bg-background-tertiary border border-border rounded focus:outline-none focus:border-accent-primary"
                                                            >
                                                                {TOKEN_TYPES.map(t => (
                                                                    <option key={t.value} value={t.value}>{t.label}</option>
                                                                ))}
                                                            </select>
                                                        </div>

                                                        {token.type === 'auto' && (
                                                            <select
                                                                value={token.autoSource || defaultAutoSource}
                                                                onChange={(e) => handleUpdateToken(template.id, token.id, {
                                                                    autoSource: e.target.value as NonNullable<NamingToken['autoSource']>,
                                                                })}
                                                                className="w-full px-2 py-1.5 text-sm bg-background-tertiary border border-border rounded focus:outline-none focus:border-accent-primary"
                                                            >
                                                                {autoSources.map(src => (
                                                                    <option key={src.value} value={src.value}>{src.label}</option>
                                                                ))}
                                                            </select>
                                                        )}

                                                        {token.type === 'dropdown' && (
                                                            <div className="space-y-2">
                                                                <div className="flex gap-2">
                                                                    <input
                                                                        type="text"
                                                                        value={newOptionValue[`${template.id}-${token.id}`] || ''}
                                                                        onChange={(e) => setNewOptionValue(prev => ({
                                                                            ...prev,
                                                                            [`${template.id}-${token.id}`]: e.target.value,
                                                                        }))}
                                                                        onKeyDown={(e) => {
                                                                            if (e.key === 'Enter') {
                                                                                handleAddOption(template.id, token.id);
                                                                            }
                                                                        }}
                                                                        placeholder="Add option..."
                                                                        className="flex-1 px-2 py-1 text-xs bg-background-tertiary border border-border rounded focus:outline-none focus:border-accent-primary"
                                                                    />
                                                                    <button
                                                                        onClick={() => handleAddOption(template.id, token.id)}
                                                                        className="px-2 py-1 text-xs bg-accent-primary text-white rounded hover:bg-accent-primary/90"
                                                                    >
                                                                        Add
                                                                    </button>
                                                                </div>
                                                                {token.options && token.options.length > 0 && (
                                                                    <div className="flex flex-wrap gap-1">
                                                                        {token.options.map(opt => (
                                                                            <span
                                                                                key={opt}
                                                                                className="inline-flex items-center gap-1 px-2 py-0.5 bg-background-secondary text-foreground-muted rounded text-xs"
                                                                            >
                                                                                {opt}
                                                                                <button
                                                                                    onClick={() => handleRemoveOption(template.id, token.id, opt)}
                                                                                    className="hover:text-accent-error"
                                                                                >
                                                                                    <X className="w-3 h-3" />
                                                                                </button>
                                                                            </span>
                                                                        ))}
                                                                    </div>
                                                                )}
                                                            </div>
                                                        )}
                                                    </div>
                                                    <button
                                                        onClick={() => handleDeleteToken(template.id, token.id)}
                                                        className="p-1 text-foreground-subtle hover:text-accent-error transition-colors"
                                                    >
                                                        <Trash2 className="w-4 h-4" />
                                                    </button>
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                </div>

                                <div className="p-3 bg-background rounded-lg border border-accent-primary/30">
                                    <span className="text-xs text-foreground-subtle">Preview:</span>
                                    <p className="text-sm font-mono text-foreground mt-1">
                                        {generatePreview(template)}
                                    </p>
                                </div>
                            </div>
                        )}
                    </div>
                ))}
            </div>

            <button
                onClick={handleAddTemplate}
                className="w-full py-3 border-2 border-dashed border-border rounded-lg text-sm text-foreground-muted hover:text-foreground hover:border-accent-primary transition-colors flex items-center justify-center gap-2"
            >
                <Plus className="w-4 h-4" />
                Add Template
            </button>
        </div>
    );
}
