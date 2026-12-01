'use client';

import React from 'react';
import { GlobalPromptSettings, DEFAULT_NAMING_TEMPLATE } from '@/types';
import { NamingTemplateEditor, type AutoSourceOption } from './NamingTemplateEditor';

interface NamingSettingsProps {
    settings: GlobalPromptSettings;
    onChange: (updates: Partial<GlobalPromptSettings>) => void;
}

const AD_AUTO_SOURCES: readonly AutoSourceOption[] = [
    { value: 'angleName', label: 'Angle Name' },
    { value: 'adType', label: 'Ad Type' },
];

export function NamingSettings({ settings, onChange }: NamingSettingsProps) {
    return (
        <NamingTemplateEditor
            title="Naming Conventions"
            subtitle="Templates for ad names"
            templates={settings.namingTemplates || [DEFAULT_NAMING_TEMPLATE]}
            defaultTemplateId={settings.defaultNamingTemplateId}
            fallbackTemplate={DEFAULT_NAMING_TEMPLATE}
            newTemplatePrefix="Template"
            autoSources={AD_AUTO_SOURCES}
            defaultAutoSource="angleName"
            onTemplatesChange={(namingTemplates) => onChange({ namingTemplates })}
            onDefaultTemplateChange={(defaultNamingTemplateId) => onChange({ defaultNamingTemplateId })}
        />
    );
}
