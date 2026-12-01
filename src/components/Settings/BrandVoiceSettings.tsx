'use client';

import React, { useEffect, useState } from 'react';
import { CheckCircle2, AlertTriangle, Sparkles, X, Plus } from 'lucide-react';
import { GlobalPromptSettings } from '@/types';
import type { CopyAnglePreset } from '@/types/copywriter';
import { getCopywriterStatus, type CopywriterStatus } from '@/lib/ai/copywriter';
import { COPY_MODELS, COPY_MODEL_KEYS, copyModelKey, type CopyModelKey } from '@/lib/ai/gemini';
import { COPY_PRESETS_MAX, COPY_PRESET_LABEL_MAX, COPY_PRESET_TEXT_MAX } from '@/lib/ai/prompts';

interface BrandVoiceSettingsProps {
    settings: GlobalPromptSettings;
    onChange: (updates: Partial<GlobalPromptSettings>) => void;
}

const LIMITS = { brandVoice: 6000, targetPersonas: 6000, killList: 50 };

// The team's copy model, and whether the team key can reach it. The key
// itself lives only in the server env (GEMINI_API_KEY).
function ModelChoice({ value, onChange }: { value: CopyModelKey; onChange: (key: CopyModelKey) => void }) {
    const [status, setStatus] = useState<CopywriterStatus | null>(null);
    const [failed, setFailed] = useState(false);

    useEffect(() => {
        getCopywriterStatus().then(setStatus).catch(() => setFailed(true));
    }, []);

    const label = COPY_MODELS[value].label;
    const usable = COPY_MODEL_KEYS.filter(k => status?.available?.[k]);
    let warning = '';
    if (failed) warning = 'Could not check the copywriter. Try again after reloading.';
    else if (status && !status.configured) warning = 'GEMINI_API_KEY is not set on the server, so the copywriter is off.';
    else if (status?.keyError) warning = `The Gemini key was rejected (${status.keyError}).`;
    else if (status?.available && !status.available[value]) {
        warning = `${label} isn't available to this key, so the copywriter uses ${usable[0] ? COPY_MODELS[usable[0]].label : status.fallback}.`;
    } else if (status && status.pageModelAvailable === false) {
        warning = `${status.pageModel} isn't available to this key, so pages are added without a summary.`;
    }

    return (
        <div className="space-y-2">
            <span className="text-sm font-medium text-foreground">Model</span>
            <div className="flex gap-2" role="radiogroup" aria-label="Copywriter model">
                {COPY_MODEL_KEYS.map(k => (
                    <button
                        key={k}
                        role="radio"
                        aria-checked={value === k}
                        onClick={() => onChange(k)}
                        className={`flex-1 px-4 py-2 rounded-lg border text-left transition-colors ${value === k
                            ? 'border-accent-primary bg-accent-primary/10 text-foreground'
                            : 'border-border bg-background-tertiary text-foreground-muted hover:text-foreground'}`}
                    >
                        <span className="block text-sm font-medium">{COPY_MODELS[k].label}</span>
                        <span className="block text-xs text-foreground-subtle">{COPY_MODELS[k].hint}</span>
                    </button>
                ))}
            </div>
            {warning ? (
                <div className="flex items-start gap-2 p-3 rounded-lg border border-amber-500/30 bg-amber-500/10 text-amber-400 text-sm">
                    <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
                    <span>{warning}</span>
                </div>
            ) : status?.available ? (
                <p className="flex items-center gap-1.5 text-xs text-foreground-subtle">
                    <CheckCircle2 className="w-3.5 h-3.5 text-green-400" /> Writing with {COPY_MODELS[value].id}. Pages are read by {status.pageModel}.
                </p>
            ) : null}
        </div>
    );
}

export function BrandVoiceSettings({ settings, onChange }: BrandVoiceSettingsProps) {
    const [killInput, setKillInput] = useState('');
    const [presetLabel, setPresetLabel] = useState('');
    const [presetText, setPresetText] = useState('');
    const presets = settings.copyPresets ?? [];

    const addKillWord = () => {
        const word = killInput.trim();
        setKillInput('');
        if (!word || settings.killList.length >= LIMITS.killList) return;
        if (settings.killList.some(w => w.toLowerCase() === word.toLowerCase())) return;
        onChange({ killList: [...settings.killList, word] });
    };

    const addPreset = () => {
        const label = presetLabel.trim().slice(0, COPY_PRESET_LABEL_MAX);
        const text = presetText.trim().slice(0, COPY_PRESET_TEXT_MAX);
        if (!label || !text || presets.length >= COPY_PRESETS_MAX) return;
        const next: CopyAnglePreset = {
            id: `preset-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            label,
            text,
        };
        onChange({ copyPresets: [...presets, next] });
        setPresetLabel('');
        setPresetText('');
    };

    const field = (key: 'brandVoice' | 'targetPersonas', label: string, help: string, placeholder: string) => (
        <div className="space-y-2">
            <div className="flex items-center justify-between">
                <label htmlFor={key} className="text-sm font-medium text-foreground">{label}</label>
                <span className={`text-xs ${settings[key].length > LIMITS[key] ? 'text-accent-error' : 'text-foreground-muted'}`}>
                    {settings[key].length} / {LIMITS[key]}
                </span>
            </div>
            <textarea
                id={key}
                value={settings[key]}
                onChange={(e) => onChange({ [key]: e.target.value.slice(0, LIMITS[key]) })}
                placeholder={placeholder}
                className="w-full h-44 px-4 py-3 bg-background-tertiary border border-border rounded-lg text-sm text-foreground placeholder:text-foreground-subtle focus:outline-none focus:border-accent-primary resize-y"
            />
            <p className="text-xs text-foreground-subtle">{help}</p>
        </div>
    );

    return (
        <div className="space-y-6">
            <div>
                <h3 className="text-lg font-semibold text-foreground mb-1 flex items-center gap-2">
                    <Sparkles className="w-4 h-4 text-purple-400" /> Copywriter
                </h3>
                <p className="text-sm text-foreground-muted">
                    Applies to every campaign. Product facts come from each campaign&apos;s Context.
                </p>
            </div>

            <ModelChoice value={copyModelKey(settings.copyModel)} onChange={copyModel => onChange({ copyModel })} />

            {field('brandVoice', 'Brand voice',
                'How the brand sounds: tone, house rules, words to use or avoid. Describe the brand, not the AI.',
                'Dry, confident, a little funny. Short sentences. At most one emoji. We say "pack", never "bag"…')}

            {field('targetPersonas', 'Target personas',
                'Who you sell to. A short paragraph each.',
                'Weekend adventurers: 28–45, camp and hike, buy gear that lasts…')}

            <div className="space-y-2">
                <div className="flex items-center justify-between">
                    <label htmlFor="kill-list" className="text-sm font-medium text-foreground">Kill list</label>
                    <span className="text-xs text-foreground-muted">{settings.killList.length} / {LIMITS.killList}</span>
                </div>
                <div className="flex gap-2">
                    <input
                        id="kill-list"
                        type="text"
                        value={killInput}
                        onChange={(e) => setKillInput(e.target.value)}
                        onKeyDown={(e) => { if (e.key === 'Enter') addKillWord(); }}
                        placeholder="Add a word or phrase to ban…"
                        disabled={settings.killList.length >= LIMITS.killList}
                        className="flex-1 px-4 py-2 bg-background-tertiary border border-border rounded-lg text-sm text-foreground placeholder:text-foreground-subtle focus:outline-none focus:border-accent-primary"
                    />
                    <button
                        onClick={addKillWord}
                        disabled={!killInput.trim() || settings.killList.length >= LIMITS.killList}
                        className="px-4 py-2 bg-accent-primary text-white rounded-lg text-sm font-medium hover:bg-accent-primary/90 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                        Add
                    </button>
                </div>
                {settings.killList.length > 0 && (
                    <div className="flex flex-wrap gap-2 mt-3">
                        {settings.killList.map(item => (
                            <span key={item} className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-accent-error/10 text-accent-error rounded-full text-xs">
                                {item}
                                <button
                                    onClick={() => onChange({ killList: settings.killList.filter(w => w !== item) })}
                                    className="hover:bg-accent-error/20 rounded-full p-0.5 transition-colors"
                                    aria-label={`Remove ${item}`}
                                >
                                    <X className="w-3 h-3" />
                                </button>
                            </span>
                        ))}
                    </div>
                )}
                <p className="text-xs text-foreground-subtle">
                    Results containing these words are dropped.
                </p>
            </div>

            <div className="space-y-2">
                <div className="flex items-center justify-between">
                    <label htmlFor="preset-label" className="text-sm font-medium text-foreground">Custom angle presets</label>
                    <span className="text-xs text-foreground-muted">{presets.length} / {COPY_PRESETS_MAX}</span>
                </div>
                <p className="text-xs text-foreground-subtle">
                    Reusable angle chips shown alongside the built-in presets in the Copywriter workbench.
                </p>
                <div className="space-y-2">
                    <input
                        id="preset-label"
                        type="text"
                        value={presetLabel}
                        onChange={(e) => setPresetLabel(e.target.value.slice(0, COPY_PRESET_LABEL_MAX))}
                        placeholder="Chip name (e.g. Us vs Them, BFCM Urgency)…"
                        disabled={presets.length >= COPY_PRESETS_MAX}
                        className="w-full px-4 py-2 bg-background-tertiary border border-border rounded-lg text-sm text-foreground placeholder:text-foreground-subtle focus:outline-none focus:border-accent-primary"
                    />
                    <div className="flex gap-2">
                        <input
                            id="preset-text"
                            type="text"
                            value={presetText}
                            onChange={(e) => setPresetText(e.target.value.slice(0, COPY_PRESET_TEXT_MAX))}
                            onKeyDown={(e) => { if (e.key === 'Enter') addPreset(); }}
                            placeholder="Direction the copywriter reads when this chip is active…"
                            disabled={presets.length >= COPY_PRESETS_MAX}
                            className="flex-1 px-4 py-2 bg-background-tertiary border border-border rounded-lg text-sm text-foreground placeholder:text-foreground-subtle focus:outline-none focus:border-accent-primary"
                        />
                        <button
                            onClick={addPreset}
                            disabled={!presetLabel.trim() || !presetText.trim() || presets.length >= COPY_PRESETS_MAX}
                            className="inline-flex items-center gap-1 px-4 py-2 bg-accent-primary text-white rounded-lg text-sm font-medium hover:bg-accent-primary/90 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                            <Plus className="w-4 h-4" /> Add
                        </button>
                    </div>
                </div>
                {presets.length > 0 && (
                    <div className="space-y-1.5 mt-3">
                        {presets.map(preset => (
                            <div key={preset.id} className="flex items-start justify-between gap-2 p-2.5 rounded-lg bg-background-tertiary border border-border">
                                <div className="min-w-0">
                                    <p className="text-xs font-semibold text-foreground">{preset.label}</p>
                                    <p className="text-xs text-foreground-muted mt-0.5">{preset.text}</p>
                                </div>
                                <button
                                    onClick={() => onChange({ copyPresets: presets.filter(p => p.id !== preset.id) })}
                                    className="p-1 rounded hover:bg-accent-error/20 text-foreground-subtle hover:text-accent-error transition-colors shrink-0"
                                    aria-label={`Remove ${preset.label}`}
                                >
                                    <X className="w-3.5 h-3.5" />
                                </button>
                            </div>
                        ))}
                    </div>
                )}
            </div>
        </div>
    );
}
