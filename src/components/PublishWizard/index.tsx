'use client';

import React, { useState, useMemo, useCallback, useRef, useEffect } from 'react';
import { authedFetch } from '@/lib/api/authedFetch';
import { startMetaOAuth } from '@/lib/meta/startMetaOAuth';
import { motion, AnimatePresence } from 'framer-motion';
import { X, ChevronRight, ChevronLeft, Loader2, CheckCircle, AlertCircle, StopCircle } from 'lucide-react';
import { AdRow, CallToAction, GlobalPromptSettings } from '@/types';
import { CAROUSEL_MIN_CARDS, isSingleAdType } from '@/types/ad-types';
import { buildStacks, publishedAssets, singleAdSizes, VARIANT_FILE_TAGS } from '@/lib/meta/multiMedia';
import { CampaignTargetStep } from './CampaignTargetStep';
import { CampaignConfigStep } from './CampaignConfigStep';
import { CreativeConfirmStep } from './CreativeConfirmStep';
import { ReviewPublishStep } from './ReviewPublishStep';
import { ConnectionStatus } from './ConnectionStatus';
import { useMetaConnection } from '@/hooks';
import { useAuth } from '@/components/AuthContext';
import { isMetaRateLimit, looksRateLimited, RATE_LIMIT_ADVICE } from '@/lib/meta/rateLimit';

// How many ads to publish concurrently. Each ad's pipeline (Drive→Meta asset
// transfers + ad creation, which may wait minutes for Meta to process a video) runs
// independently, so concurrency overlaps those waits. Kept deliberately low to
// stay well within Meta/Drive rate limits — safe to raise once proven in prod.
const PUBLISH_CONCURRENCY = 3;

// A Drive token that runs out mid-batch fails every later upload, so a batch
// only starts with at least this long left on it.
const DRIVE_TOKEN_MIN_LEFT_MS = 15 * 60 * 1000;

// Extra asks when Meta is still processing a video after the route's 4-minute
// wait, so a large video gets up to about 12 minutes in all.
const VIDEO_EXTRA_WAITS = 2;

// Assets inside one ad that transfer at once (on top of PUBLISH_CONCURRENCY ads).
const ASSET_CONCURRENCY = 4;

/**
 * Run `worker` over `items` with at most `limit` in flight at once. Results are
 * written back by index (order preserved); an item skipped because `shouldStop`
 * fired is left `undefined`. In-flight work always finishes — stopping only
 * prevents NEW items from starting, matching the wizard's "finish current,
 * skip the rest" semantics.
 */
async function runPool<T, R>(
    items: T[],
    limit: number,
    worker: (item: T, index: number) => Promise<R>,
    shouldStop?: () => boolean,
): Promise<(R | undefined)[]> {
    const results: (R | undefined)[] = new Array(items.length);
    let next = 0;
    const runWorker = async () => {
        while (next < items.length) {
            if (shouldStop?.()) return;
            const i = next++; // synchronous between awaits — no race on `next`
            results[i] = await worker(items[i], i);
        }
    };
    await Promise.all(
        Array.from({ length: Math.min(limit, items.length) }, runWorker)
    );
    return results;
}

// ============================================
// Types for Wizard State
// ============================================

export type CampaignTargetType = 'new' | 'existing';
export type CampaignType = 'ASC' | 'STANDARD';
export type CampaignObjective =
    | 'OUTCOME_AWARENESS'
    | 'OUTCOME_ENGAGEMENT'
    | 'OUTCOME_TRAFFIC'
    | 'OUTCOME_LEADS'
    | 'OUTCOME_SALES'
    | 'OUTCOME_APP_PROMOTION';
export type OptimizationGoal =
    // Awareness
    | 'REACH'
    | 'THRUPLAY'
    | 'AD_RECALL_LIFT'
    // Engagement
    | 'POST_ENGAGEMENT'
    | 'TWO_SECOND_CONTINUOUS_VIDEO_VIEWS'
    // Traffic
    | 'LANDING_PAGE_VIEWS'
    | 'LINK_CLICKS'
    // Leads
    | 'LEAD_GENERATION'
    | 'QUALITY_LEAD'
    | 'CONVERSATIONS'
    // Sales
    | 'OFFSITE_CONVERSIONS'
    | 'VALUE';
export type SpecialAdCategory = 'FINANCIAL_PRODUCTS_SERVICES' | 'EMPLOYMENT' | 'HOUSING' | 'ISSUES_ELECTIONS_POLITICS';
export type ConversionEvent = 'PURCHASE' | 'ADD_TO_CART' | 'INITIATE_CHECKOUT' | 'COMPLETE_REGISTRATION' | 'LEAD' | 'OTHER';
export type BudgetLevel = 'campaign' | 'adset';

export interface CreativeEnhancements {
    enhance_cta: boolean;
    adapt_to_placement: boolean;
    product_extensions: boolean;
    video_auto_crop: boolean;
    show_summary: boolean;
    inline_comment: boolean;
    image_brightness_and_contrast: boolean;
    reveal_details_over_time: boolean;
    site_extensions: boolean;
    text_optimizations: boolean;
    image_animation: boolean;
    add_text_overlay: boolean;
    image_templates: boolean;
    image_touchups: boolean;
}

export type AdSetMode = 'existing' | 'new';

export interface WizardSettings {
    // Step 1: Campaign Target
    targetType: CampaignTargetType;
    existingCampaignId?: string;
    existingCampaignName?: string;
    existingCampaignObjective?: string; // Objective of the selected existing campaign
    existingCampaignIsCBO?: boolean;    // Campaign manages budget (CBO) — new ad sets must not set one
    existingCampaignSpecialAdCategories?: string[]; // Campaign's special ad categories — restrict new ad set targeting
    adSetMode?: AdSetMode;              // For existing campaigns: reuse an ad set or create a new one
    newAdSetName?: string;              // Name for the ad set when adSetMode === 'new'
    existingAdSetId?: string;
    existingAdSetName?: string;

    // Step 2: Configuration (for new campaigns)
    campaignName: string;
    campaignType: CampaignType;
    adSetName: string;
    objective: CampaignObjective;
    optimizationGoal: OptimizationGoal;
    dailyBudget: number; // in dollars
    budgetLevel: BudgetLevel; // 'campaign' = CBO, 'adset' = ad set level budget
    specialAdCategories: SpecialAdCategory[];
    pixelId?: string; // Required for OUTCOME_SALES/OFFSITE_CONVERSIONS campaigns
    conversionEvent: ConversionEvent; // What conversion to optimize for (default: PURCHASE)
    useIncrementalAttribution: boolean; // Meta incremental attribution optimization
    enhancements: CreativeEnhancements; // Advantage+ creative enhancement toggles
    scheduledStartDate?: string; // ISO 8601 start date for the ad set (undefined = start when activated)

    // Step 3: Per-ad overrides (indexed by ad row ID)
    adOverrides: Record<string, {
        destinationUrl?: string;
        callToAction?: CallToAction;
    }>;
    // Global defaults for Step 3
    destinationUrl?: string;
    callToAction?: CallToAction;
}

export interface AdPublishResult {
    rowId: string;
    adName: string;
    success: boolean;
    metaAdId?: string;
    error?: string;
    errorDetail?: string; // Human-readable explanation of what went wrong
    warning?: string; // Published, but something needs a look (e.g. Meta didn't keep every multi-media item)
}

// Progress tracking for publish flow
export interface PublishProgress {
    currentStep: 'campaign' | 'adSet' | 'assets' | 'ads' | 'complete' | 'stopped';
    campaignStatus: 'pending' | 'in-progress' | 'done' | 'error';
    adSetStatus: 'pending' | 'in-progress' | 'done' | 'error';
    adsTotal: number;
    adsCompleted: number;
    adsInFlight?: number;   // ads currently publishing concurrently
    currentAdName?: string;
}

interface PublishWizardProps {
    isOpen: boolean;
    onClose: () => void;
    selectedAds: AdRow[];
    campaignName: string; // From BuildMode campaign
    driveFolderUrl?: string | null; // Google Drive folder URL for asset link
    /** The page's team settings (UTM parameters, age floor), so a save in Settings applies at once. */
    globalSettings: GlobalPromptSettings;
    /** Pre-tick "send them again" when opened via a Republish action. */
    defaultIncludeSent?: boolean;
    onPublishComplete?: (results: AdPublishResult[]) => void; // Called as ads publish (and at batch end)
}

const STEPS = [
    { id: 1, label: 'Campaign Target' },
    { id: 2, label: 'Configuration' },
    { id: 3, label: 'Creative Confirm' },
    { id: 4, label: 'Review & Publish' },
];

const ALL_ENHANCEMENTS_ON: CreativeEnhancements = {
    enhance_cta: true,
    adapt_to_placement: true,
    product_extensions: true,
    video_auto_crop: true,
    show_summary: true,
    inline_comment: true,
    image_brightness_and_contrast: true,
    reveal_details_over_time: true,
    site_extensions: true,
    text_optimizations: true,
    image_animation: true,
    add_text_overlay: true,
    image_templates: true,
    image_touchups: true,
};

// Sensible ad-set optimization defaults per campaign objective, used when
// creating a new ad set inside an existing campaign (where the objective is
// fixed by the campaign).
export function deriveAdSetDefaults(objective: string | undefined): {
    optimizationGoal: OptimizationGoal;
    conversionEvent: ConversionEvent;
    needsPixel: boolean;
} {
    switch (objective) {
        case 'OUTCOME_SALES':
            return { optimizationGoal: 'OFFSITE_CONVERSIONS', conversionEvent: 'PURCHASE', needsPixel: true };
        case 'OUTCOME_LEADS':
            return { optimizationGoal: 'OFFSITE_CONVERSIONS', conversionEvent: 'LEAD', needsPixel: true };
        case 'OUTCOME_TRAFFIC':
            return { optimizationGoal: 'LANDING_PAGE_VIEWS', conversionEvent: 'PURCHASE', needsPixel: false };
        case 'OUTCOME_ENGAGEMENT':
            return { optimizationGoal: 'POST_ENGAGEMENT', conversionEvent: 'PURCHASE', needsPixel: false };
        case 'OUTCOME_AWARENESS':
            return { optimizationGoal: 'REACH', conversionEvent: 'PURCHASE', needsPixel: false };
        default:
            return { optimizationGoal: 'LINK_CLICKS', conversionEvent: 'PURCHASE', needsPixel: false };
    }
}

function makeInitialSettings(campaignName: string, adSetName: string): WizardSettings {
    return {
        targetType: 'new',
        campaignName,
        campaignType: 'STANDARD',
        adSetName,
        adSetMode: 'existing',
        objective: 'OUTCOME_SALES',
        optimizationGoal: 'OFFSITE_CONVERSIONS',
        dailyBudget: 10,
        budgetLevel: 'campaign',
        specialAdCategories: [],
        conversionEvent: 'PURCHASE',
        useIncrementalAttribution: true,
        enhancements: { ...ALL_ENHANCEMENTS_ON },
        adOverrides: {},
        scheduledStartDate: undefined,
    };
}

export function PublishWizard({
    isOpen,
    onClose,
    selectedAds,
    campaignName,
    driveFolderUrl,
    globalSettings,
    defaultIncludeSent = false,
    onPublishComplete,
}: PublishWizardProps) {
    const [currentStep, setCurrentStep] = useState(1);
    const [isPublishing, setIsPublishing] = useState(false);
    const [isStopping, setIsStopping] = useState(false);
    const [publishResults, setPublishResults] = useState<AdPublishResult[] | null>(null);
    const [createdCampaignId, setCreatedCampaignId] = useState<string | null>(null);
    const [publishProgress, setPublishProgress] = useState<PublishProgress | null>(null);
    const abortPublishRef = useRef(false);
    // Set when Meta answers with a rate limit: the batch starts no new ads
    const rateLimitedRef = useRef(false);
    // Incremented on close/unmount so a publish awaiting validateConnections() can't resume after close
    const publishSessionRef = useRef(0);
    // Preserves the user's configured ad-set fields if a new campaign succeeds but its ad set fails
    const recoveredFromNewCampaignRef = useRef(false);
    // Set when a step before the ads failed (e.g. the ad set), so step 4 can say what's already in Meta
    const [setupError, setSetupError] = useState<string | null>(null);

    // Lifted Step 1 campaign naming template state so navigating Back from Step 2 never wipes tokens
    const defaultCampaignTemplateId =
        globalSettings.defaultCampaignNamingTemplateId || globalSettings.campaignNamingTemplates?.[0]?.id || '';
    const [campaignTemplateId, setCampaignTemplateId] = useState(defaultCampaignTemplateId);
    const [campaignTokenValues, setCampaignTokenValues] = useState<Record<string, string>>({});
    const [lastPushedCampaignName, setLastPushedCampaignName] = useState('');

    // Ads already sent to Meta are left out unless the person asks to send them again:
    // publishing them a second time makes duplicate ads.
    const [includeSent, setIncludeSent] = useState(defaultIncludeSent);
    const [wasOpen, setWasOpen] = useState(isOpen);
    if (isOpen !== wasOpen) {
        setWasOpen(isOpen);
        if (isOpen) setIncludeSent(defaultIncludeSent);
    }
    useEffect(() => () => { publishSessionRef.current += 1; }, []);

    const alreadySent = useMemo(() => selectedAds.filter(a => a.lastPublishedAt), [selectedAds]);
    const unsent = useMemo(() => selectedAds.filter(a => !a.lastPublishedAt), [selectedAds]);
    // Frozen when publishing starts: rows gain lastPublishedAt as results are
    // saved, and the results table must keep showing the ads it published.
    const [publishedAds, setPublishedAds] = useState<AdRow[] | null>(null);
    const adsToPublish = publishedAds ?? (includeSent ? selectedAds : unsent);

    // Pre-publish validation state
    interface ValidationState {
        status: 'idle' | 'validating' | 'passed' | 'failed';
        meta: { valid: boolean | null; error?: string; storeUnavailable?: boolean };
        drive: { valid: boolean | null; error?: string };
    }
    const [validation, setValidation] = useState<ValidationState>({
        status: 'idle',
        meta: { valid: null },
        drive: { valid: null },
    });

    // Get Meta connection for API calls
    const { connection: metaConnection } = useMetaConnection();

    // Get Google Drive access token for asset transfers
    const { driveAccessToken, driveTokenExpiresAt, reconnectDrive } = useAuth();

    // Generate default ad set name with date
    const defaultAdSetName = useMemo(() => {
        const date = new Date();
        const monthDay = date.toLocaleDateString('en-US', { month: 'short', day: '2-digit' });
        return `${campaignName} - ${monthDay}`;
    }, [campaignName]);

    const [settings, setSettings] = useState<WizardSettings>(
        () => makeInitialSettings(campaignName, defaultAdSetName)
    );

    const updateSettings = useCallback((updates: Partial<WizardSettings>) => {
        setSettings(prev => ({ ...prev, ...updates }));
    }, []);

    const canProceed = useMemo(() => {
        switch (currentStep) {
            case 1: {
                if (settings.targetType === 'existing') {
                    if (!settings.existingCampaignId) return false;
                    if (settings.adSetMode === 'new') {
                        const { needsPixel } = deriveAdSetDefaults(settings.existingCampaignObjective);
                        const budgetOk = settings.existingCampaignIsCBO || settings.dailyBudget >= 1;
                        const pixelOk = !needsPixel || !!settings.pixelId;
                        return !!settings.newAdSetName?.trim() && budgetOk && pixelOk;
                    }
                    return !!settings.existingAdSetId;
                }
                const needsPixel = settings.optimizationGoal === 'OFFSITE_CONVERSIONS' || settings.optimizationGoal === 'VALUE';
                return !!settings.campaignName.trim() && (!needsPixel || !!settings.pixelId);
            }
            case 2:
                if (settings.targetType === 'new') {
                    const needsPixel = settings.optimizationGoal === 'OFFSITE_CONVERSIONS' || settings.optimizationGoal === 'VALUE';
                    return settings.dailyBudget >= 1 && !!settings.adSetName.trim() && (!needsPixel || !!settings.pixelId);
                }
                return true;
            case 3:
                return true; // All overrides are optional
            case 4:
                return true;
            default:
                return false;
        }
    }, [currentStep, settings]);

    const handleNext = () => {
        if (currentStep < 4 && canProceed) {
            setCurrentStep(prev => prev + 1);
        }
    };

    const handleBack = () => {
        if (currentStep > 1) {
            setCurrentStep(prev => prev - 1);
        }
    };

    // Validate connections before publishing
    const validateConnections = async (
        driveToken: string | null = driveAccessToken,
        driveExpiresAt: number | null = driveTokenExpiresAt,
    ): Promise<boolean> => {
        setValidation({
            status: 'validating',
            meta: { valid: null },
            drive: { valid: null },
        });

        let metaValid = false;
        let driveValid = false;
        let metaError: string | undefined;
        let metaStoreUnavailable = false;
        let driveError: string | undefined;

        // Validate Meta connection + token with real API call
        if (!metaConnection) {
            metaError = 'Meta is not connected';
        } else if (!metaConnection.selectedAdAccountId) {
            metaError = 'No Meta ad account selected (Settings → Connections)';
        } else if (!metaConnection.selectedPageId) {
            metaError = 'No Facebook Page selected (Settings → Connections)';
        } else {
            try {
                const res = await authedFetch('/api/meta/validate', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({}),
                });
                const data = await res.json().catch(() => ({}));
                if (res.status === 503 || data.code === 'TOKEN_STORE_UNAVAILABLE') {
                    metaStoreUnavailable = true;
                    metaError = 'Server could not reach the Meta token store (503). Reconnecting will not help — retry in a moment.';
                } else {
                    metaValid = data.valid === true;
                    if (!metaValid) {
                        metaError = data.reason || data.error || 'Meta token expired';
                    }
                }
            } catch {
                metaError = 'Validation request failed';
            }
        }

        // Validate Drive token (check if token exists and make a lightweight call)
        if (driveToken && driveExpiresAt !== null && driveExpiresAt - Date.now() < DRIVE_TOKEN_MIN_LEFT_MS) {
            driveError = 'Drive sign-in runs out soon — reconnect Drive first';
        } else if (driveToken) {
            try {
                const res = await fetch('https://www.googleapis.com/drive/v3/about?fields=user', {
                    headers: { Authorization: `Bearer ${driveToken}` },
                });
                driveValid = res.ok;
                if (!driveValid) {
                    driveError = 'Drive token expired';
                }
            } catch {
                driveError = 'Drive validation failed';
            }
        } else {
            driveError = 'Drive is not connected';
        }

        const allValid = metaValid && driveValid;
        setValidation({
            status: allValid ? 'passed' : 'failed',
            meta: { valid: metaValid, error: metaError, storeUnavailable: metaStoreUnavailable },
            drive: { valid: driveValid, error: driveError },
        });

        return allValid;
    };

    // Handle Meta reconnect
    const handleMetaReconnect = async () => {
        try {
            await startMetaOAuth();
        } catch (err) {
            console.error('Failed to start Meta reconnect:', err);
        }
    };

    // Handle Drive reconnect
    const handleDriveReconnect = async () => {
        try {
            const token = await reconnectDrive();
            // Re-validate with the new token (this render's driveAccessToken is the old one)
            if (token) await validateConnections(token, null); // just issued: no need to check its time
        } catch (err) {
            console.error('Drive reconnect failed:', err);
        }
    };
    // Classify publish errors into human-readable explanations
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const classifyPublishError = (data: any): string => {
        const msg = (data?.error || data?.details?.message || '').toLowerCase();
        const code = data?.errorCode || data?.details?.code;
        const subcode = data?.details?.error_subcode;

        if (data?.code === 'TOKEN_STORE_UNAVAILABLE') {
            return 'The server could not reach the Meta token store (503). Reconnecting will not help — try again in a moment.';
        }
        // Meta's request limits clear by waiting; retrying sooner keeps them full
        if (isMetaRateLimit(code) || looksRateLimited(msg)) {
            return RATE_LIMIT_ADVICE;
        }
        // Token expired (Meta codes 190 / 102 or requireMetaToken TOKEN_EXPIRED)
        if (code === 190 || code === 102 || data?.code === 'TOKEN_EXPIRED' || (msg.includes('token') && msg.includes('expir'))) {
            return 'Your Meta access token has expired. Close this dialog, reconnect Meta, and try again.';
        }
        // Video failed on Meta — retrying won't help (check before "processing")
        if (msg.includes('failed processing')) {
            return 'Meta could not process this video. Re-upload the file (or export it again) and publish this ad again.';
        }
        // Video not ready / no thumbnail yet
        if (msg.includes('video') && (msg.includes('not ready') || msg.includes('processing') || msg.includes('thumbnail'))) {
            return 'Meta is still processing this video, which can take several minutes for large files. Wait a few minutes and publish this ad again.';
        }
        // Dynamic Creative limit
        if (subcode === 1885553 || msg.includes('dynamic creative')) {
            return 'The target ad set has a Dynamic Creative restriction (1 ad per set). Try publishing to a different ad set or create a new campaign.';
        }
        // Permission errors
        if (code === 10 || code === 200 || msg.includes('permission')) {
            return 'Your Meta account may not have permission for this ad account. Check your permissions in Business Manager.';
        }
        // Invalid parameter
        if (code === 100 && !subcode && !data?.details?.error_user_msg) {
            return 'Meta rejected part of this ad. Check the image, text, URL and format.';
        }
        // Drive transfer failed
        if (msg.includes('transfer') || msg.includes('drive')) {
            return 'Copying the file from Drive to Meta failed. Reconnect Drive and publish again.';
        }
        // Meta's own explanation (error_user_title / error_user_msg) usually
        // names the real cause; the top-level message is often just
        // "Invalid parameter"
        const userTitle = data?.details?.error_user_title;
        const userMsg = data?.details?.error_user_msg;
        if (userTitle || userMsg) {
            return `Meta: ${[userTitle, userMsg].filter(Boolean).join(' — ')}`;
        }
        // Generic fallback
        return `Meta returned an error: "${data?.error || 'Unknown error'}". Check the ad's content (URL, copy, image) and try again.`;
    };
    // The raw error line under the explanation: message plus code/subcode
    // and fbtrace_id, so a screenshot is enough to find it in the logs
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rawPublishError = (data: any): string => {
        const d = data?.details;
        const code = d?.code ?? data?.errorCode;
        const codes = [
            code && `code ${code}`,
            d?.error_subcode && `subcode ${d.error_subcode}`,
            d?.fbtrace_id && `trace ${d.fbtrace_id}`,
        ].filter(Boolean).join(', ');
        return `${data?.error || 'Failed to create ad'}${codes ? ` (${codes})` : ''}`;
    };

    const handlePublish = async () => {
        const session = ++publishSessionRef.current;
        // First, validate connections
        const isValid = await validateConnections();
        // Bail if the user closed the wizard while connections were validating
        if (session !== publishSessionRef.current) return;
        if (!isValid) {
            return;
        }

        const ads = adsToPublish;
        if (ads.length === 0) return;
        abortPublishRef.current = false;
        rateLimitedRef.current = false;
        setIsStopping(false);
        setPublishedAds(ads);
        setSetupError(null);
        setIsPublishing(true);
        const results: AdPublishResult[] = [];
        let campaignCreatedId: string | null = null;
        const reportedRowIds = new Set<string>();

        // Initialize progress tracking
        const createsAdSet = settings.targetType === 'new' ||
            (settings.targetType === 'existing' && settings.adSetMode === 'new');
        setPublishProgress({
            currentStep: settings.targetType === 'new' ? 'campaign' : createsAdSet ? 'adSet' : 'ads',
            campaignStatus: settings.targetType === 'new' ? 'pending' : 'done',
            adSetStatus: createsAdSet ? 'pending' : 'done',
            adsTotal: ads.length,
            adsCompleted: 0,
        });

        try {
            // Validate Meta connection
            if (!metaConnection?.selectedAdAccountId) {
                throw new Error('Meta account not connected');
            }

            if (!metaConnection?.selectedPageId) {
                throw new Error('No Facebook Page selected. Please select a page in Settings > Connections.');
            }

            // Get ad set ID based on target type
            let targetAdSetId: string | null = null;

            if (settings.targetType === 'existing' && settings.adSetMode === 'new') {
                // If we recovered from a new-campaign ad-set failure, preserve the user's
                // configured ad-set settings instead of overwriting them with objective defaults.
                const derived = deriveAdSetDefaults(settings.existingCampaignObjective);
                const recovered = recoveredFromNewCampaignRef.current;
                const optimizationGoal = recovered ? settings.optimizationGoal : derived.optimizationGoal;
                const conversionEvent = recovered ? settings.conversionEvent : derived.conversionEvent;
                const needsPixel = optimizationGoal === 'OFFSITE_CONVERSIONS' || optimizationGoal === 'VALUE';
                const isASC = recovered ? settings.campaignType === 'ASC' : false;
                const useIncrementalAttribution = recovered
                    ? (settings.existingCampaignObjective === 'OUTCOME_SALES' ? settings.useIncrementalAttribution : false)
                    : false;

                setPublishProgress(prev => prev ? {
                    ...prev,
                    currentStep: 'adSet',
                    campaignStatus: 'done',
                    adSetStatus: 'in-progress',
                } : prev);

                const adSetRes = await authedFetch('/api/meta/adset', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        adAccountId: metaConnection.selectedAdAccountId,
                        campaignId: settings.existingCampaignId,
                        name: settings.newAdSetName,
                        dailyBudget: settings.existingCampaignIsCBO ? undefined : settings.dailyBudget,
                        budgetLevel: settings.existingCampaignIsCBO ? 'campaign' : 'adset',
                        optimizationGoal,
                        isASC,
                        pixelId: needsPixel ? settings.pixelId : undefined,
                        conversionEvent,
                        useIncrementalAttribution,
                        pageId: metaConnection.selectedPageId,
                        objective: settings.existingCampaignObjective,
                        specialAdCategories: settings.existingCampaignSpecialAdCategories || [],
                        ageMin: globalSettings.defaultAgeMin,
                        startTime: recovered ? (settings.scheduledStartDate || undefined) : undefined,
                    }),
                });

                const adSetData = await adSetRes.json().catch(() => ({ error: `Ad set request failed (${adSetRes.status})` }));
                if (!adSetRes.ok || !adSetData.success) {
                    console.error('Ad Set creation failed:', JSON.stringify(adSetData, null, 2));
                    throw new Error(classifyPublishError(adSetData));
                }

                recoveredFromNewCampaignRef.current = false;
                targetAdSetId = adSetData.adSetId;
                setPublishProgress(prev => prev ? {
                    ...prev,
                    currentStep: 'ads',
                    adSetStatus: 'done',
                } : prev);
            } else if (settings.targetType === 'existing') {
                targetAdSetId = settings.existingAdSetId || null;
            } else {
                // NEW CAMPAIGN FLOW: Create campaign and ad set first
                setPublishProgress(prev => prev ? { ...prev, currentStep: 'campaign', campaignStatus: 'in-progress' } : prev);

                const campaignRes = await authedFetch('/api/meta/campaign', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        adAccountId: metaConnection.selectedAdAccountId,
                        name: settings.campaignName,
                        objective: settings.objective,
                        specialAdCategories: settings.specialAdCategories,
                        campaignType: settings.campaignType,
                        budgetLevel: settings.budgetLevel,
                        dailyBudget: settings.budgetLevel === 'campaign' ? settings.dailyBudget : undefined,
                    }),
                });

                const campaignData = await campaignRes.json().catch(() => ({ error: `Campaign request failed (${campaignRes.status})` }));

                if (!campaignRes.ok || !campaignData.success) {
                    console.error('Campaign creation failed:', JSON.stringify(campaignData, null, 2));
                    throw new Error(classifyPublishError(campaignData));
                }
                campaignCreatedId = campaignData.campaignId;
                setCreatedCampaignId(campaignData.campaignId);

                if (abortPublishRef.current) {
                    throw new Error('Stopped after creating the campaign.');
                }

                // Update progress: Campaign done, starting Ad Set
                setPublishProgress(prev => prev ? {
                    ...prev,
                    currentStep: 'adSet',
                    campaignStatus: 'done',
                    adSetStatus: 'in-progress'
                } : prev);

                // Step 2: Create Ad Set
                const adSetRes = await authedFetch('/api/meta/adset', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        adAccountId: metaConnection.selectedAdAccountId,
                        campaignId: campaignData.campaignId,
                        name: settings.adSetName,
                        dailyBudget: settings.budgetLevel === 'adset' ? settings.dailyBudget : undefined,
                        budgetLevel: settings.budgetLevel,
                        optimizationGoal: settings.optimizationGoal,
                        isASC: settings.campaignType === 'ASC',
                        specialAdCategories: settings.specialAdCategories,
                        pixelId: settings.pixelId,
                        conversionEvent: settings.conversionEvent,
                        useIncrementalAttribution: settings.objective === 'OUTCOME_SALES' ? settings.useIncrementalAttribution : false,
                        pageId: metaConnection.selectedPageId,
                        objective: settings.objective,
                        ageMin: globalSettings.defaultAgeMin,
                        startTime: settings.scheduledStartDate || undefined,
                    }),
                });

                const adSetData = await adSetRes.json().catch(() => ({ error: `Ad set request failed (${adSetRes.status})` }));
                if (!adSetRes.ok || !adSetData.success) {
                    console.error('Ad Set creation failed - Full Response:', JSON.stringify(adSetData, null, 2));
                    throw new Error(classifyPublishError(adSetData));
                }

                targetAdSetId = adSetData.adSetId;

                setPublishProgress(prev => prev ? {
                    ...prev,
                    currentStep: 'ads',
                    adSetStatus: 'done'
                } : prev);
            }

            if (!targetAdSetId) {
                throw new Error('No ad set available. Please select an existing ad set or configure a new campaign.');
            }

            const urlParameters = globalSettings.urlParameters || '';

            // Shared Drive rename coordination: first valid row to claim a file
            // renames it, and other rows wait for that rename promise before
            // starting transferOnce so Meta and Drive filenames stay aligned.
            const renameClaims = new Set<string>();
            const renamePromises = new Map<string, Promise<void>>();

            // Each Drive file goes to Meta once per batch. Keep 504 timeouts
            // (transcode may still finish in Cloud Run) and rate-limit failures
            // cached so another row doesn't spawn duplicate transcode/Meta load.
            type Transfer = {
                success?: boolean;
                type?: 'image' | 'video';
                hash?: string;
                videoId?: string;
                error?: string;
                errorCode?: number;
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                details?: any;
                httpStatus?: number;
            };
            const transfers = new Map<string, Promise<Transfer>>();
            const transferOnce = (driveFileId: string, assetType: 'image' | 'video', fileName: string): Promise<Transfer> => {
                const key = `${assetType}:${driveFileId}`;
                const known = transfers.get(key);
                if (known) return known;
                const started: Promise<Transfer> = (async (): Promise<Transfer> => {
                    // Wait for any in-flight Drive rename of this file so the upload name matches
                    const pendingRename = renamePromises.get(driveFileId);
                    if (pendingRename) await pendingRename;
                    const res = await authedFetch('/api/meta/upload/from-drive', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            googleAccessToken: driveAccessToken,
                            adAccountId: metaConnection.selectedAdAccountId,
                            driveFileId,
                            assetType,
                            fileName,
                        }),
                    });
                    const data = (await res.json().catch(() => ({
                        success: false,
                        error: `Upload request failed (${res.status})`,
                    }))) as Transfer;
                    return { ...data, httpStatus: res.status };
                })().catch((err): Transfer => ({ success: false, error: err instanceof Error ? err.message : 'Transfer failed' }));
                transfers.set(key, started);
                started.then(result => {
                    if (!result.success) {
                        const keepCached = result.httpStatus === 504
                            || isMetaRateLimit(result.errorCode ?? result.details?.code)
                            || looksRateLimited(result.error);
                        if (!keepCached) transfers.delete(key);
                    }
                });
                return started;
            };

            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const noteRateLimit = (data: any) => {
                if (isMetaRateLimit(data?.errorCode ?? data?.details?.code) || looksRateLimited(data?.error)) {
                    rateLimitedRef.current = true;
                }
            };

            // Wait for each video once per batch, checking abort/rate-limit between asks.
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            type Readiness = { ok: true } | { ok: false; permanent?: boolean; data: any };
            const readiness = new Map<string, Promise<Readiness>>();
            const readyOnce = (videoId: string): Promise<Readiness> => {
                const known = readiness.get(videoId);
                if (known) return known;
                const started = (async (): Promise<Readiness> => {
                    for (let ask = 0; ; ask++) {
                        if (abortPublishRef.current || rateLimitedRef.current) {
                            return { ok: false, data: { error: rateLimitedRef.current ? 'Meta request limit' : 'Stopped by user' } };
                        }
                        const res = await authedFetch('/api/meta/video-ready', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ videoIds: [videoId] }),
                        });
                        const data = await res.json().catch(() => ({ error: `Video check failed (${res.status})` }));
                        const status = data?.videos?.[0]?.status;
                        if (status === 'ready') return { ok: true };
                        if (status === 'error') return { ok: false, permanent: true, data: { error: 'Video failed processing on Meta' } };
                        if (status === 'timeout' && ask < VIDEO_EXTRA_WAITS) continue;
                        if (status === 'timeout') return { ok: false, data: { error: 'Video is still processing on Meta' } };
                        noteRateLimit(data);
                        return { ok: false, data };
                    }
                })().catch((err): Readiness => ({ ok: false, data: { error: err instanceof Error ? err.message : 'Video check failed' } }));
                readiness.set(videoId, started);
                started.then(r => {
                    if (!r.ok && !r.permanent && !rateLimitedRef.current) {
                        readiness.delete(videoId);
                    }
                });
                return started;
            };

            // Process each ad — pipelines run concurrently via a bounded pool.
            const publishOneAd = async (ad: AdRow): Promise<AdPublishResult> => {
                setPublishProgress(prev => prev ? {
                    ...prev,
                    currentStep: 'ads',
                    adsInFlight: (prev.adsInFlight ?? 0) + 1,
                } : prev);

                try {
                    // Use `??` for destinationUrl override so clearing it doesn't silently fall back
                    const overrides = settings.adOverrides[ad.id] || {};
                    const destinationUrl = (overrides.destinationUrl ?? settings.destinationUrl ?? ad.slots.destinationUrl ?? '').trim();
                    const callToAction = overrides.callToAction || settings.callToAction || ad.callToAction || 'LEARN_MORE';
                    const adName = ad.generatedAdName || ad.angleName || `Ad ${ad.id.slice(0, 6)}`;

                    if (!destinationUrl) {
                        return {
                            rowId: ad.id,
                            adName,
                            success: false,
                            error: 'No destination URL specified',
                        };
                    }

                    if (!ad.adType) {
                        return {
                            rowId: ad.id,
                            adName,
                            success: false,
                            error: 'No ad type picked',
                            errorDetail: 'Pick an ad type for this row in Build (Multi-Media, Carousel, Single Image or Single Video), then publish it again.',
                        };
                    }

                    const isCarousel = ad.adType === 'carousel';
                    const isMultiMedia = ad.adType === 'multi_media';
                    const isSingle = isSingleAdType(ad.adType);
                    const assetsToUpload = publishedAssets(ad.adType, ad.assets);

                    // Claim renames synchronously AFTER validating the row and computing
                    // the assets that actually publish (never claim skipped/invalid assets).
                    const myRenames = new Set<string>();
                    for (const asset of assetsToUpload) {
                        if (asset.driveFileId && !renameClaims.has(asset.driveFileId)) {
                            renameClaims.add(asset.driveFileId);
                            myRenames.add(asset.driveFileId);
                        }
                    }

                    const imageHashes: string[] = [];
                    const videoIds: string[] = [];
                    const orderedCards: Array<{ type: 'image' | 'video'; name?: string; hash?: string; videoId?: string; width?: number; height?: number; stack?: number }> = [];

                    const singleTags = isSingle && assetsToUpload.length > 1
                        ? singleAdSizes(assetsToUpload).sizes.map(s => s.variant && VARIANT_FILE_TAGS[s.variant])
                        : [];

                    const stackOf = new Map<number, { index: number; tag?: string; size: number }>();
                    if (isMultiMedia) {
                        buildStacks(assetsToUpload).forEach((stack, index) =>
                            stack.members.forEach((member, k) => {
                                const variant = stack.variants[k];
                                stackOf.set(member, { index, tag: variant && VARIANT_FILE_TAGS[variant], size: stack.members.length });
                            })
                        );
                    }

                    type Card = (typeof orderedCards)[number];
                    let transferError: string | undefined;
                    let transferErrorDetail: string | undefined;
                    const cardsByIndex = await runPool(
                        assetsToUpload,
                        ASSET_CONCURRENCY,
                        async (asset, assetIndex): Promise<Card | null> => {
                            try {
                                if (!asset.driveFileId || !driveAccessToken) {
                                    console.warn('Asset missing driveFileId or no Drive token:', asset.id);
                                    return null;
                                }
                                const stackInfo = stackOf.get(assetIndex);
                                const suffix = assetsToUpload.length <= 1 ? ''
                                    : stackInfo
                                        ? `_${stackInfo.index + 1}${stackInfo.tag ? `_${stackInfo.tag}` : ''}`
                                        : singleTags[assetIndex]
                                            ? `_${singleTags[assetIndex]}`
                                            : `_${assetIndex + 1}`;

                                const extMatch = asset.originalName?.match(/\.([a-z0-9]{2,5})$/i);
                                const ext = extMatch ? extMatch[1].toLowerCase() : asset.type === 'video' ? 'mp4' : 'jpg';
                                const newFileName = `${adName}${suffix}.${ext}`;

                                // Step 1: rename the Drive file (first row to claim it)
                                if (myRenames.has(asset.driveFileId)) {
                                    const fileId = asset.driveFileId;
                                    const renamePromise = (async () => {
                                        try {
                                            const renameRes = await authedFetch('/api/drive/rename', {
                                                method: 'POST',
                                                headers: { 'Content-Type': 'application/json' },
                                                body: JSON.stringify({
                                                    googleAccessToken: driveAccessToken,
                                                    fileId,
                                                    newName: newFileName,
                                                }),
                                            });
                                            if (!renameRes.ok) {
                                                console.warn('File rename returned non-OK:', renameRes.status);
                                            }
                                        } catch (renameError) {
                                            console.warn('File rename failed (continuing anyway):', renameError);
                                        }
                                    })();
                                    renamePromises.set(fileId, renamePromise);
                                    await renamePromise;
                                }

                                // Step 2: Drive → Meta, once per file for the whole batch
                                const transferData = await transferOnce(asset.driveFileId, asset.type, newFileName);
                                const stack = stackInfo?.index;
                                if (transferData.success && transferData.type === 'image' && transferData.hash) {
                                    return { type: 'image', name: asset.name, hash: transferData.hash, ...asset.dimensions, stack };
                                }
                                if (transferData.success && transferData.type === 'video' && transferData.videoId) {
                                    return { type: 'video', name: asset.name, videoId: transferData.videoId, ...asset.dimensions, stack };
                                }
                                console.error('Drive-to-Meta transfer failed:', transferData.error);
                                noteRateLimit(transferData);
                                transferError ??= rawPublishError(transferData);
                                transferErrorDetail ??= classifyPublishError(transferData);
                                return null;
                            } catch (assetError) {
                                console.error('Error processing asset:', asset.id, assetError);
                                return null;
                            }
                        },
                        () => rateLimitedRef.current,
                    );

                    for (const card of cardsByIndex) {
                        if (!card) continue;
                        orderedCards.push(card);
                        if (card.type === 'image' && card.hash) imageHashes.push(card.hash);
                        if (card.type === 'video' && card.videoId) videoIds.push(card.videoId);
                    }

                    if (rateLimitedRef.current && orderedCards.length < assetsToUpload.length) {
                        return {
                            rowId: ad.id,
                            adName,
                            success: false,
                            error: transferError ?? 'Stopped: Meta request limit',
                            errorDetail: transferErrorDetail ?? RATE_LIMIT_ADVICE,
                        };
                    }

                    if (imageHashes.length === 0 && videoIds.length === 0) {
                        return {
                            rowId: ad.id,
                            adName,
                            success: false,
                            error: transferError ?? 'No assets could be uploaded',
                            errorDetail: transferErrorDetail ?? 'Copying the file from Drive to Meta failed, usually because Drive signed out mid-batch. Reconnect Drive and publish this ad again.',
                        };
                    }

                    if (isCarousel && orderedCards.length < Math.max(CAROUSEL_MIN_CARDS, assetsToUpload.length)) {
                        return {
                            rowId: ad.id,
                            adName,
                            success: false,
                            error: orderedCards.length < CAROUSEL_MIN_CARDS
                                ? 'Carousel needs at least 2 cards'
                                : 'Carousel is missing cards',
                            errorDetail: `Only ${orderedCards.length} of ${assetsToUpload.length} asset(s) uploaded successfully. Carousel cards pair with headlines by position, so publishing with missing cards would shift the deck — check the failed transfers and republish.`,
                        };
                    }

                    if (!isCarousel && orderedCards.length < assetsToUpload.length) {
                        return {
                            rowId: ad.id,
                            adName,
                            success: false,
                            error: 'Some assets failed to upload',
                            errorDetail: transferErrorDetail
                                ? `Only ${orderedCards.length} of ${assetsToUpload.length} asset(s) uploaded, so the ad wasn't published with a partial set. ${transferErrorDetail}`
                                : `Only ${orderedCards.length} of ${assetsToUpload.length} asset(s) uploaded successfully, so the ad wasn't published with a partial set. Check the failed transfers (often an expired Drive session — try reconnecting Drive) and republish.`,
                        };
                    }

                    // Respect `isCustomized`: a locally cleared slot stays blank, never falls back to masterItem.text
                    const getSlotText = (slot: { isCustomized?: boolean; localText?: string; masterItem: { text: string } } | null): string | null => {
                        if (!slot) return null;
                        return slot.isCustomized ? (slot.localText ?? '') : slot.masterItem.text;
                    };

                    const primaryTexts = (isCarousel
                        ? (ad.slots.primaryTexts || []).slice(0, 1)
                        : (ad.slots.primaryTexts || []))
                        .map(getSlotText)
                        .filter((t): t is string => t !== null && t.trim() !== '');

                    // Carousel headlines pair by position — pad to orderedCards.length with ''
                    const rawCarouselHeadlines = (ad.slots.headlines || [])
                        .slice(0, orderedCards.length)
                        .map(s => (getSlotText(s) || '').trim());
                    while (isCarousel && rawCarouselHeadlines.length < orderedCards.length) {
                        rawCarouselHeadlines.push('');
                    }
                    const headlines = isCarousel
                        ? rawCarouselHeadlines
                        : (ad.slots.headlines || [])
                            .map(getSlotText)
                            .filter((t): t is string => t !== null && t.trim() !== '');

                    if (isCarousel && !headlines.some(Boolean)) {
                        return {
                            rowId: ad.id,
                            adName,
                            success: false,
                            error: 'Carousel needs at least one headline',
                            errorDetail: 'Fill at least Headline 1 — carousel cards pair with headlines by position.',
                        };
                    }

                    // Wait for all unique videos on this ad in parallel (once per batch via readyOnce)
                    const uniqueVideoIds = [...new Set(videoIds)];
                    if (uniqueVideoIds.length > 0) {
                        const readinessChecks = await Promise.all(uniqueVideoIds.map(readyOnce));
                        for (const r of readinessChecks) {
                            if (!r.ok) noteRateLimit(r.data);
                        }
                        const failedReady = readinessChecks.find(r => !r.ok);
                        if (failedReady && !failedReady.ok) {
                            return {
                                rowId: ad.id,
                                adName,
                                success: false,
                                error: rawPublishError(failedReady.data),
                                errorDetail: classifyPublishError(failedReady.data),
                            };
                        }
                    }

                    if (rateLimitedRef.current) {
                        return {
                            rowId: ad.id,
                            adName,
                            success: false,
                            error: 'Not started: Meta request limit',
                            errorDetail: RATE_LIMIT_ADVICE,
                        };
                    }

                    const selectedPage = metaConnection.pages?.find(p => p.id === metaConnection.selectedPageId);
                    let publishData;
                    for (let ask = 0; ; ask++) {
                        if (ask > 0 && (abortPublishRef.current || rateLimitedRef.current)) {
                            break;
                        }
                        const publishRes = await authedFetch('/api/meta/publish/ad', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                                adAccountId: metaConnection.selectedAdAccountId,
                                adSetId: targetAdSetId,
                                pageId: metaConnection.selectedPageId,
                                instagramActorId: selectedPage?.instagramAccountId || '',
                                adName,
                                destinationUrl,
                                callToAction,
                                primaryTexts,
                                headlines,
                                imageHashes,
                                videoIds,
                                urlParameters,
                                adType: ad.adType,
                                ...(isCarousel && { cards: orderedCards }),
                                ...(isMultiMedia && { media: orderedCards }),
                                ...(isSingle && orderedCards.length > 1 && { media: orderedCards }),
                                pixelId: settings.pixelId || '',
                                enhancements: settings.enhancements,
                            }),
                        });
                        publishData = await publishRes.json().catch(() => ({
                            success: false,
                            error: `Publish request failed (${publishRes.status})`,
                        }));
                        const stillProcessing = !publishData.success
                            && /still processing/i.test(publishData.error || '');
                        if (!stillProcessing || ask >= VIDEO_EXTRA_WAITS) break;
                    }

                    if (publishData?.success) {
                        const successResult: AdPublishResult = {
                            rowId: ad.id,
                            adName,
                            success: true,
                            metaAdId: publishData.adId,
                            ...(publishData.warning && { warning: publishData.warning }),
                        };
                        // Persist each successful ad immediately so closing/reloading
                        // mid-batch never loses lastPublishedAt for earlier ads.
                        if (onPublishComplete && !reportedRowIds.has(ad.id)) {
                            reportedRowIds.add(ad.id);
                            onPublishComplete([successResult]);
                        }
                        return successResult;
                    } else {
                        console.error('Publish failed for ad:', ad.id, publishData);
                        noteRateLimit(publishData);
                        return {
                            rowId: ad.id,
                            adName,
                            success: false,
                            error: rawPublishError(publishData),
                            errorDetail: classifyPublishError(publishData),
                        };
                    }
                } catch (adError) {
                    console.error('Error publishing ad:', ad.id, adError);
                    return {
                        rowId: ad.id,
                        adName: ad.generatedAdName || ad.angleName || `Ad ${ad.id.slice(0, 6)}`,
                        success: false,
                        error: adError instanceof Error ? adError.message : 'Unknown error',
                        errorDetail: 'Publishing failed unexpectedly. Check your connection and try again.',
                    };
                } finally {
                    setPublishProgress(prev => prev ? {
                        ...prev,
                        adsInFlight: Math.max(0, (prev.adsInFlight ?? 1) - 1),
                        adsCompleted: prev.adsCompleted + 1,
                    } : prev);
                }
            };

            setPublishProgress(prev => prev ? { ...prev, currentStep: 'ads', adsCompleted: 0, adsInFlight: 0 } : prev);

            const settled = await runPool(
                ads,
                PUBLISH_CONCURRENCY,
                publishOneAd,
                () => abortPublishRef.current || rateLimitedRef.current,
            );
            settled.forEach((r, i) => {
                if (r) results.push(r);
                else if (rateLimitedRef.current && !abortPublishRef.current) {
                    const ad = ads[i];
                    results.push({
                        rowId: ad.id,
                        adName: ad.generatedAdName || ad.angleName || `Ad ${ad.id.slice(0, 6)}`,
                        success: false,
                        error: 'Not started: Meta request limit',
                        errorDetail: RATE_LIMIT_ADVICE,
                    });
                }
            });

            setPublishResults(results);

            const wasStopped = abortPublishRef.current;
            setPublishProgress(prev => prev ? {
                ...prev,
                currentStep: wasStopped ? 'stopped' : 'complete',
                adsCompleted: results.length,
                adsInFlight: 0,
                currentAdName: undefined,
            } : prev);

            // Report any successful results not yet persisted incrementally
            const unreported = results.filter(r => r.success && !reportedRowIds.has(r.rowId));
            if (onPublishComplete && unreported.length > 0) {
                onPublishComplete(unreported);
            }
        } catch (error) {
            console.error('Publish failed:', error);
            const message = error instanceof Error ? error.message : 'Unknown error occurred';
            if (campaignCreatedId) {
                recoveredFromNewCampaignRef.current = true;
                setSettings(prev => ({
                    ...prev,
                    targetType: 'existing',
                    existingCampaignId: campaignCreatedId!,
                    existingCampaignName: prev.campaignName,
                    existingCampaignObjective: prev.campaignType === 'ASC' ? 'OUTCOME_SALES' : prev.objective,
                    existingCampaignIsCBO: prev.budgetLevel === 'campaign',
                    existingCampaignSpecialAdCategories: prev.specialAdCategories,
                    adSetMode: 'new',
                    newAdSetName: prev.adSetName,
                }));
                setPublishedAds(null);
                setPublishProgress(null);
                setSetupError(`Campaign "${settings.campaignName}" was created in Meta, but its ad set failed: ${message}. Publish again to add the ad set and ads to that campaign.`);
                return;
            }
            // Route all pre-ad setup failures to setupError so the user sees the
            // real explanation, can click Back to fix settings, and can retry.
            setPublishedAds(null);
            setPublishProgress(null);
            setSetupError(message);
        } finally {
            setIsPublishing(false);
            setIsStopping(false);
        }
    };

    const handleClose = () => {
        publishSessionRef.current += 1;
        setCurrentStep(1);
        setPublishResults(null);
        setSettings(makeInitialSettings(campaignName, defaultAdSetName));
        setCreatedCampaignId(null);
        setPublishProgress(null);
        setPublishedAds(null);
        setIncludeSent(false);
        setSetupError(null);
        setIsStopping(false);
        setValidation({ status: 'idle', meta: { valid: null }, drive: { valid: null } });
        setCampaignTemplateId(defaultCampaignTemplateId);
        setCampaignTokenValues({});
        setLastPushedCampaignName('');
        abortPublishRef.current = false;
        rateLimitedRef.current = false;
        recoveredFromNewCampaignRef.current = false;
        onClose();
    };

    if (!isOpen) return null;
    const isBusy = isPublishing || validation.status === 'validating';

    return (
        <AnimatePresence>
            <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm"
                onClick={(e) => e.target === e.currentTarget && !isBusy && handleClose()}
            >
                <motion.div
                    initial={{ scale: 0.95, opacity: 0 }}
                    animate={{ scale: 1, opacity: 1 }}
                    exit={{ scale: 0.95, opacity: 0 }}
                    className="relative w-full max-w-4xl max-h-[85vh] bg-background-secondary border border-border rounded-2xl shadow-2xl overflow-hidden flex flex-col"
                >
                    {/* Header */}
                    <div className="flex items-center justify-between px-6 py-4 border-b border-border">
                        <div>
                            <h2 className="text-xl font-semibold text-foreground">Publish to Meta</h2>
                            <p className="text-sm text-foreground-muted">
                                Publishing {adsToPublish.length} ad{adsToPublish.length !== 1 ? 's' : ''}
                            </p>
                        </div>
                        <button
                            onClick={handleClose}
                            disabled={isBusy}
                            className="p-2 rounded-lg hover:bg-background-tertiary transition-colors disabled:opacity-50"
                        >
                            <X className="w-5 h-5 text-foreground-muted" />
                        </button>
                    </div>

                    {/* Step Indicator */}
                    <div className="flex items-center justify-center gap-2 px-6 py-4 bg-background-tertiary/50">
                        {STEPS.map((step, index) => (
                            <React.Fragment key={step.id}>
                                <div
                                    className={`flex items-center gap-2 px-3 py-1.5 rounded-full text-sm font-medium transition-colors ${currentStep === step.id
                                        ? 'bg-cyan-500 text-white'
                                        : currentStep > step.id
                                            ? 'bg-cyan-500/20 text-cyan-400'
                                            : 'bg-background-tertiary text-foreground-muted'
                                        }`}
                                >
                                    {currentStep > step.id ? (
                                        <CheckCircle className="w-4 h-4" />
                                    ) : (
                                        <span className="w-5 h-5 flex items-center justify-center rounded-full bg-black/20 text-xs">
                                            {step.id}
                                        </span>
                                    )}
                                    <span className="hidden sm:inline">{step.label}</span>
                                </div>
                                {index < STEPS.length - 1 && (
                                    <ChevronRight className="w-4 h-4 text-foreground-subtle" />
                                )}
                            </React.Fragment>
                        ))}
                    </div>

                    {/* Step Content */}
                    <div className="flex-1 overflow-y-auto px-6 py-6">
                        {currentStep === 1 && (
                            <div className="space-y-6">
                                {/* Connection Status */}
                                <ConnectionStatus />

                                {/* Campaign Target Step */}
                                <CampaignTargetStep
                                    settings={settings}
                                    onUpdate={updateSettings}
                                    metaConnection={metaConnection}
                                    globalSettings={globalSettings}
                                    campaignTemplateId={campaignTemplateId}
                                    onCampaignTemplateIdChange={setCampaignTemplateId}
                                    campaignTokenValues={campaignTokenValues}
                                    onCampaignTokenValuesChange={setCampaignTokenValues}
                                    lastPushedCampaignName={lastPushedCampaignName}
                                    onCampaignNameAssembled={(name) => {
                                        setLastPushedCampaignName(name);
                                        updateSettings({ campaignName: name });
                                    }}
                                />
                            </div>
                        )}
                        {currentStep === 2 && (
                            <CampaignConfigStep
                                settings={settings}
                                onUpdate={updateSettings}
                            />
                        )}
                        {currentStep === 3 && (
                            <CreativeConfirmStep
                                settings={settings}
                                selectedAds={adsToPublish}
                                onUpdate={updateSettings}
                            />
                        )}
                        {currentStep === 4 && setupError && (
                            <div className="mb-4 flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm text-amber-300">
                                <AlertCircle className="w-4 h-4 mt-0.5 flex-shrink-0" />
                                {setupError}
                            </div>
                        )}
                        {currentStep === 4 && alreadySent.length > 0 && !publishedAds && (
                            <label className="mb-4 flex items-start gap-2 rounded-lg border border-blue-500/30 bg-blue-500/10 px-3 py-2 text-sm text-blue-200 cursor-pointer">
                                <input
                                    type="checkbox"
                                    className="mt-0.5"
                                    checked={includeSent}
                                    disabled={isPublishing}
                                    onChange={e => setIncludeSent(e.target.checked)}
                                />
                                <span>
                                    {alreadySent.length} of these ad{alreadySent.length !== 1 ? 's were' : ' was'} already sent to Meta, so {alreadySent.length !== 1 ? "they're" : "it's"} left out. Tick to send {alreadySent.length !== 1 ? 'them' : 'it'} again as new ads.
                                </span>
                            </label>
                        )}
                        {currentStep === 4 && (
                            <ReviewPublishStep
                                settings={settings}
                                selectedAds={adsToPublish}
                                onUpdate={updateSettings}
                                publishResults={publishResults}
                                isPublishing={isPublishing}
                                publishProgress={publishProgress}
                                driveFolderUrl={driveFolderUrl ?? undefined}
                                metaCampaignId={createdCampaignId ?? settings.existingCampaignId ?? undefined}
                                metaAdAccountId={metaConnection?.selectedAdAccountId ?? undefined}
                            />
                        )}
                    </div>

                    {/* Footer */}
                    <div className="flex items-center justify-between px-6 py-4 border-t border-border bg-background-tertiary/50">
                        <button
                            onClick={handleBack}
                            disabled={currentStep === 1 || isBusy || publishResults !== null}
                            className="flex items-center gap-2 px-4 py-2 rounded-lg text-foreground-muted hover:text-foreground hover:bg-background-tertiary transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                            <ChevronLeft className="w-4 h-4" />
                            Back
                        </button>

                        <div className="flex items-center gap-3">
                            {isPublishing && !publishResults && (
                                <button
                                    onClick={() => { abortPublishRef.current = true; setIsStopping(true); }}
                                    disabled={isStopping}
                                    className="flex items-center gap-2 px-4 py-2 rounded-lg bg-red-500/20 text-red-400 border border-red-500/30 hover:bg-red-500/30 hover:text-red-300 transition-colors font-medium text-sm disabled:opacity-60"
                                >
                                    <StopCircle className="w-4 h-4" />
                                    {isStopping ? 'Stopping (finishing in-flight)...' : 'Stop Publishing'}
                                </button>
                            )}
                            {publishResults && (
                                <button
                                    onClick={handleClose}
                                    className="px-4 py-2 rounded-lg bg-background-tertiary text-foreground hover:bg-background transition-colors"
                                >
                                    Close
                                </button>
                            )}

                            {currentStep < 4 ? (
                                <button
                                    onClick={handleNext}
                                    disabled={!canProceed}
                                    className="flex items-center gap-2 px-5 py-2 rounded-lg bg-cyan-500 text-white font-medium hover:bg-cyan-600 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                                >
                                    Continue
                                    <ChevronRight className="w-4 h-4" />
                                </button>
                            ) : !publishResults ? (
                                <div className="flex items-center gap-3 flex-wrap justify-end">
                                    {/* Validation UI */}
                                    {validation.status === 'validating' && (
                                        <div className="flex items-center gap-2 text-sm text-foreground-muted">
                                            <Loader2 className="w-4 h-4 animate-spin text-cyan-500" />
                                            Validating connections...
                                        </div>
                                    )}
                                    {validation.status === 'failed' && (
                                        <div className="flex items-center gap-2 flex-wrap">
                                            {!validation.meta.valid && validation.meta.storeUnavailable && (
                                                <span className="text-xs text-amber-300 max-w-xs">
                                                    {validation.meta.error}
                                                </span>
                                            )}
                                            {!validation.meta.valid && !validation.meta.storeUnavailable && (
                                                <button
                                                    onClick={handleMetaReconnect}
                                                    title={validation.meta.error}
                                                    className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-amber-500/20 text-amber-400 border border-amber-500/30 hover:bg-amber-500/30 transition-colors"
                                                >
                                                    <AlertCircle className="w-3.5 h-3.5" />
                                                    Reconnect Meta{validation.meta.error ? ` (${validation.meta.error})` : ''}
                                                </button>
                                            )}
                                            {!validation.drive.valid && (
                                                <button
                                                    onClick={handleDriveReconnect}
                                                    title={validation.drive.error}
                                                    className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-amber-500/20 text-amber-400 border border-amber-500/30 hover:bg-amber-500/30 transition-colors"
                                                >
                                                    <AlertCircle className="w-3.5 h-3.5" />
                                                    Reconnect Drive{validation.drive.error ? ` (${validation.drive.error})` : ''}
                                                </button>
                                            )}
                                        </div>
                                    )}
                                    <button
                                        onClick={handlePublish}
                                        disabled={isBusy || adsToPublish.length === 0}
                                        className="flex items-center gap-2 px-5 py-2 rounded-lg bg-cyan-500 text-white font-medium hover:bg-cyan-600 transition-colors disabled:opacity-50"
                                    >
                                        {isPublishing ? (
                                            <>
                                                <Loader2 className="w-4 h-4 animate-spin" />
                                                Publishing...
                                            </>
                                        ) : validation.status === 'validating' ? (
                                            <>
                                                <Loader2 className="w-4 h-4 animate-spin" />
                                                Validating...
                                            </>
                                        ) : validation.status === 'failed' ? (
                                            'Retry Publish'
                                        ) : (
                                            'Publish to Meta'
                                        )}
                                    </button>
                                </div>
                            ) : null}
                        </div>
                    </div>
                </motion.div>
            </motion.div>
        </AnimatePresence>
    );
}
