'use client';

import React, { useState } from 'react';
import { GlobalPromptSettings, DEFAULT_CAMPAIGN_NAMING_TEMPLATE, DEFAULT_CAMPAIGN_TYPES } from '@/types';
import { ChevronDown, ChevronUp, Pencil } from 'lucide-react';
import { NamingTemplateEditor, type AutoSourceOption } from './NamingTemplateEditor';

interface CampaignNamingSettingsProps {
    settings: GlobalPromptSettings;
    onChange: (updates: Partial<GlobalPromptSettings>) => void;
}

const CAMPAIGN_AUTO_SOURCES: readonly AutoSourceOption[] = [
    { value: 'date', label: 'Date (MM.DD.YYYY)' },
    { value: 'campaignType', label: 'Campaign Type' },
];

export function CampaignNamingSettings({ settings, onChange }: CampaignNamingSettingsProps) {
    const campaignTypes = settings.campaignTypes || DEFAULT_CAMPAIGN_TYPES;
    const [showAliasEditor, setShowAliasEditor] = useState(false);

    const handleUpdateCampaignTypeAlias = (typeId: string, newAlias: string) => {
        onChange({
            campaignTypes: campaignTypes.map(ct => (ct.id === typeId ? { ...ct, namingAlias: newAlias } : ct)),
        });
    };

    return (
        <NamingTemplateEditor
            title="Campaign Naming Conventions"
            subtitle="Templates for campaign names"
            templates={settings.campaignNamingTemplates || []}
            defaultTemplateId={settings.defaultCampaignNamingTemplateId}
            fallbackTemplate={DEFAULT_CAMPAIGN_NAMING_TEMPLATE}
            newTemplatePrefix="Campaign Template"
            autoSources={CAMPAIGN_AUTO_SOURCES}
            defaultAutoSource="date"
            onTemplatesChange={(campaignNamingTemplates) => onChange({ campaignNamingTemplates })}
            onDefaultTemplateChange={(defaultCampaignNamingTemplateId) => onChange({ defaultCampaignNamingTemplateId })}
            previewAutoToken={(tok) => {
                if (tok.autoSource === 'date') {
                    const d = new Date();
                    return `${(d.getMonth() + 1).toString().padStart(2, '0')}.${d.getDate().toString().padStart(2, '0')}.${d.getFullYear()}`;
                }
                if (tok.autoSource === 'campaignType') {
                    return campaignTypes[0]?.namingAlias || 'STD';
                }
                return `[${tok.autoSource || tok.label}]`;
            }}
            headerExtra={
                <div className="p-3 rounded-lg bg-background-tertiary/50 border border-border">
                    <button
                        onClick={() => setShowAliasEditor(!showAliasEditor)}
                        className="w-full flex items-center justify-between text-left"
                    >
                        <div className="flex items-center gap-2">
                            <Pencil className="w-3.5 h-3.5 text-foreground-muted" />
                            <span className="text-xs font-medium text-foreground-muted uppercase tracking-wide">
                                Campaign Type Aliases
                            </span>
                        </div>
                        {showAliasEditor ? (
                            <ChevronUp className="w-3.5 h-3.5 text-foreground-subtle" />
                        ) : (
                            <ChevronDown className="w-3.5 h-3.5 text-foreground-subtle" />
                        )}
                    </button>
                    {showAliasEditor && (
                        <div className="mt-3 space-y-2">
                            <p className="text-xs text-foreground-muted mb-2">
                                Shorthand for each campaign type in names
                            </p>
                            {campaignTypes.map(ct => (
                                <div key={ct.id} className="flex items-center gap-3">
                                    <span className="text-xs text-foreground-muted w-40 truncate">{ct.displayName}</span>
                                    <span className="text-xs text-foreground-subtle">→</span>
                                    <input
                                        type="text"
                                        value={ct.namingAlias}
                                        onChange={(e) => handleUpdateCampaignTypeAlias(ct.id, e.target.value)}
                                        className="flex-1 px-2 py-1 text-xs bg-background border border-border rounded focus:outline-none focus:border-accent-primary font-mono"
                                    />
                                </div>
                            ))}
                        </div>
                    )}
                </div>
            }
        />
    );
}
