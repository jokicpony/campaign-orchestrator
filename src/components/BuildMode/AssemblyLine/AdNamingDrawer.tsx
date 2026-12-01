'use client';

import React from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { X } from 'lucide-react';
import { AdRow as AdRowType, GlobalPromptSettings, AdTypeConfig } from '@/types';

interface AdNamingDrawerProps {
    isOpen: boolean;
    onClose: () => void;
    row: AdRowType;
    globalSettings?: GlobalPromptSettings;
    adTypesConfig: AdTypeConfig[];
    computedGeneratedName: string;
    onUpdate: (updates: Partial<AdRowType>) => void;
}

/**
 * Expandable inline ad-naming token builder inside an AdRow.
 */
export function AdNamingDrawer({
    isOpen,
    onClose,
    row,
    globalSettings,
    adTypesConfig,
    computedGeneratedName,
    onUpdate,
}: AdNamingDrawerProps) {
    const templates = globalSettings?.namingTemplates || [];
    const defaultTemplateId = globalSettings?.defaultNamingTemplateId;
    const activeTemplate = templates.find(t => t.id === row.namingValues?.templateId)
        || templates.find(t => t.id === defaultTemplateId)
        || templates[0];

    return (
        <AnimatePresence>
            {isOpen && (
                <motion.div
                    initial={{ opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: 'auto' }}
                    exit={{ opacity: 0, height: 0 }}
                    className="mb-4 p-3 rounded-lg bg-background-tertiary border border-border"
                >
                    {templates.length === 0 ? (
                        <div className="flex items-center justify-between">
                            <p className="text-xs text-foreground-muted">
                                No templates. <span className="text-accent-primary">Settings → Naming</span> to configure.
                            </p>
                            <button
                                onClick={onClose}
                                className="p-1 rounded hover:bg-background text-foreground-muted"
                            >
                                <X className="w-3 h-3" />
                            </button>
                        </div>
                    ) : (
                        <div className="space-y-2">
                            <div className="flex items-center gap-2">
                                <span className="text-xs text-foreground-subtle whitespace-nowrap">Template:</span>
                                <select
                                    value={activeTemplate?.id || ''}
                                    onChange={(e) => {
                                        onUpdate({
                                            namingValues: {
                                                templateId: e.target.value,
                                                values: row.namingValues?.values || {},
                                            },
                                        });
                                    }}
                                    className="flex-1 px-2 py-1 text-xs rounded bg-background border border-border focus:border-accent-primary focus:outline-none"
                                >
                                    {templates.map(t => (
                                        <option key={t.id} value={t.id}>{t.name}</option>
                                    ))}
                                </select>
                                <button
                                    onClick={onClose}
                                    className="p-1 rounded hover:bg-background text-foreground-muted"
                                >
                                    <X className="w-3 h-3" />
                                </button>
                            </div>

                            {activeTemplate && (
                                <div className="flex flex-wrap items-center gap-2">
                                    {activeTemplate.tokens.map((token, idx) => (
                                        <React.Fragment key={token.id}>
                                            {idx > 0 && (
                                                <span className="text-foreground-subtle text-xs">{activeTemplate.separator}</span>
                                            )}
                                            <div className="flex items-center gap-1">
                                                <span className="text-[10px] text-foreground-subtle">{token.label}:</span>
                                                {token.type === 'dropdown' && token.options ? (
                                                    <select
                                                        value={row.namingValues?.values?.[token.key] || ''}
                                                        onChange={(e) => {
                                                            onUpdate({
                                                                namingValues: {
                                                                    templateId: activeTemplate.id,
                                                                    values: {
                                                                        ...row.namingValues?.values,
                                                                        [token.key]: e.target.value,
                                                                    },
                                                                },
                                                            });
                                                        }}
                                                        className="px-1.5 py-0.5 text-xs rounded bg-background border border-border focus:border-accent-primary focus:outline-none min-w-[80px]"
                                                    >
                                                        <option value="">—</option>
                                                        {token.options.map(opt => (
                                                            <option key={opt} value={opt}>{opt}</option>
                                                        ))}
                                                    </select>
                                                ) : token.type === 'auto' ? (
                                                    <span className="px-1.5 py-0.5 text-xs rounded bg-background/50 border border-border/50 text-foreground-muted">
                                                        {token.autoSource === 'angleName'
                                                            ? (row.angleName || '—')
                                                            : (adTypesConfig.find(t => t.id === row.adType)?.namingAlias || row.adType || '—')}
                                                    </span>
                                                ) : (
                                                    <input
                                                        type="text"
                                                        value={row.namingValues?.values?.[token.key] || ''}
                                                        onChange={(e) => {
                                                            onUpdate({
                                                                namingValues: {
                                                                    templateId: activeTemplate.id,
                                                                    values: {
                                                                        ...row.namingValues?.values,
                                                                        [token.key]: e.target.value,
                                                                    },
                                                                },
                                                            });
                                                        }}
                                                        placeholder="..."
                                                        className="px-1.5 py-0.5 text-xs rounded bg-background border border-border focus:border-accent-primary focus:outline-none w-20"
                                                    />
                                                )}
                                            </div>
                                        </React.Fragment>
                                    ))}
                                </div>
                            )}

                            <div className="flex items-center gap-2 pt-1 border-t border-border/50">
                                <span className="text-[10px] text-foreground-subtle">Ad Name:</span>
                                <code className="flex-1 px-2 py-1 text-xs font-mono rounded bg-background border border-accent-primary/30 text-foreground truncate">
                                    {computedGeneratedName || '(fill tokens above)'}
                                </code>
                                {computedGeneratedName && computedGeneratedName !== row.generatedAdName && (
                                    <span className="text-[10px] text-foreground-muted animate-pulse">Saving...</span>
                                )}
                                {computedGeneratedName && computedGeneratedName === row.generatedAdName && (
                                    <span className="text-[10px] text-green-400">✓ Saved</span>
                                )}
                            </div>
                        </div>
                    )}
                </motion.div>
            )}
        </AnimatePresence>
    );
}
