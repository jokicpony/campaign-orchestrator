'use client';

import React, { useState, useMemo, useCallback, useRef, useEffect } from 'react';
import { authedFetch } from '@/lib/api/authedFetch';
import { startMetaOAuth } from '@/lib/meta/startMetaOAuth';
import { motion, AnimatePresence } from 'framer-motion';
import { X, ChevronRight, ChevronLeft, Loader2, CheckCircle, AlertCircle, StopCircle } from 'lucide-react';
import { AdRow, GlobalPromptSettings } from '@/types';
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
import { createVideoChecker, type VideoCheck } from '@/lib/meta/videoChecker';
import { createMetaPacer, getRememberedMetaUsage, META_CALL_POINTS, noteUsageFromResponse } from '@/lib/meta/metaPacer';
import {
    classifyPublishError,
    computeAssetFileName,
    deriveAdSetDefaults,
    getPublishSlotText,
    makeInitialSettings,
    rawPublishError,
    runPool,
    type AdPublishResult,
    type PublishProgress,
    type WizardSettings,
} from '@/lib/meta/publishHelpers';

export type {
    AdPublishResult,
    AdSetMode,
    BudgetLevel,
    CampaignObjective,
    CampaignTargetType,
    CampaignType,
    ConversionEvent,
    CreativeEnhancements,
    OptimizationGoal,
    PublishProgress,
    SpecialAdCategory,
    WizardSettings,
} from '@/lib/meta/publishHelpers';
export { deriveAdSetDefaults };

// Two-phase batch publish for Meta's Development tier (60 pts / 5 min):
//   Phase 1: Upload unique videos strictly 1 at a time (so Meta processes
//            earlier videos in the background for free while later ones upload),
//            then upload unique images 2 at a time.
//   Phase 2: Publish ads 1 at a time, using the already-uploaded media.
const VIDEO_UPLOAD_CONCURRENCY = 1;
const IMAGE_UPLOAD_CONCURRENCY = 2;
const PUBLISH_CONCURRENCY = 1;

// A Drive token that runs out mid-batch fails every later upload, so a batch
// only starts with at least this long left on it.
const DRIVE_TOKEN_MIN_LEFT_MS = 15 * 60 * 1000;

// Extra asks when Meta is still processing a video after the route's 4-minute
// wait, so a large video gets up to about 12 minutes in all.
const VIDEO_EXTRA_WAITS = 2;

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
    // Aborts in-flight video readiness polls and Drive transfers when the user stops or closes
    const publishAbortRef = useRef<AbortController | null>(null);
    // Set when Drive returns 401 mid-batch so remaining ads fail fast instead of hammering Drive
    const driveAuthExpiredRef = useRef(false);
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
    useEffect(() => () => {
        publishSessionRef.current += 1;
        abortPublishRef.current = true;
        publishAbortRef.current?.abort();
    }, []);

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
        if ('targetType' in updates || 'existingCampaignId' in updates) {
            recoveredFromNewCampaignRef.current = false;
        }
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
                noteUsageFromResponse(res);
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
        driveAuthExpiredRef.current = false;
        rateLimitedRef.current = false;
        publishAbortRef.current?.abort();
        publishAbortRef.current = new AbortController();
        // Paces the batch's Meta calls by Meta's own usage reading, so a big
        // batch slows down instead of hitting the Development tier's block
        const pacingSignal = publishAbortRef.current.signal;
        const pacer = createMetaPacer({
            stopped: () => abortPublishRef.current || rateLimitedRef.current,
            wait: ms => new Promise<void>(resolve => {
                const timer = setTimeout(resolve, ms);
                pacingSignal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
            }),
            onPacing: pct => setPublishProgress(prev => prev ? { ...prev, pacingPct: pct ?? undefined } : prev),
            stoppedBody: () => (abortPublishRef.current
                ? { success: false, error: 'Stopped' }
                : { success: false, error: 'Not started: Meta request limit', errorCode: 17 }),
            initialUsage: getRememberedMetaUsage(),
        });
        setIsStopping(false);
        setPublishedAds(ads);
        setSetupError(null);
        setIsPublishing(true);
        const results: AdPublishResult[] = [];
        let campaignCreatedId: string | null = null;
        const reportedRowIds = new Set<string>();

        // Pre-plan every ad so Phase 1 knows the exact unique media list up front
        type PlannedAd = {
            ad: AdRow;
            adName: string;
            destinationUrl: string;
            callToAction: string;
            isCarousel: boolean;
            isMultiMedia: boolean;
            isSingle: boolean;
            assetsToUpload: AdRow['assets'];
            stackOf: Map<number, { index: number; tag?: string; size: number }>;
            plannedNames: string[];
            preError?: AdPublishResult;
        };
        const plannedAds: PlannedAd[] = ads.map(ad => {
            const overrides = settings.adOverrides[ad.id] || {};
            const destinationUrl = (overrides.destinationUrl ?? settings.destinationUrl ?? ad.slots.destinationUrl ?? '').trim();
            const callToAction = overrides.callToAction || settings.callToAction || ad.callToAction || 'LEARN_MORE';
            const adName = ad.generatedAdName || ad.angleName || `Ad ${ad.id.slice(0, 6)}`;

            if (!destinationUrl) {
                return {
                    ad, adName, destinationUrl, callToAction,
                    isCarousel: false, isMultiMedia: false, isSingle: false,
                    assetsToUpload: [], stackOf: new Map(), plannedNames: [],
                    preError: { rowId: ad.id, adName, success: false, error: 'No destination URL specified' },
                };
            }
            if (!ad.adType) {
                return {
                    ad, adName, destinationUrl, callToAction,
                    isCarousel: false, isMultiMedia: false, isSingle: false,
                    assetsToUpload: [], stackOf: new Map(), plannedNames: [],
                    preError: {
                        rowId: ad.id,
                        adName,
                        success: false,
                        error: 'No ad type picked',
                        errorDetail: 'Pick an ad type for this row in Build (Multi-Media, Carousel, Single Image or Single Video), then publish it again.',
                    },
                };
            }

            const isCarousel = ad.adType === 'carousel';
            const isMultiMedia = ad.adType === 'multi_media';
            const isSingle = isSingleAdType(ad.adType);
            const assetsToUpload = publishedAssets(ad.adType, ad.assets);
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
            const plannedNames = assetsToUpload.map((asset, assetIndex) =>
                computeAssetFileName({
                    adName,
                    assetIndex,
                    totalAssets: assetsToUpload.length,
                    assetType: asset.type,
                    originalName: asset.originalName,
                    stackInfo: stackOf.get(assetIndex),
                    singleTag: singleTags[assetIndex],
                })
            );
            return { ad, adName, destinationUrl, callToAction, isCarousel, isMultiMedia, isSingle, assetsToUpload, stackOf, plannedNames };
        });

        type MediaUploadJob = {
            key: string;
            driveFileId: string;
            assetType: 'image' | 'video';
            fileName: string;
            displayName: string;
        };
        const uniqueMediaMap = new Map<string, MediaUploadJob>();
        for (const plan of plannedAds) {
            if (plan.preError) continue;
            plan.assetsToUpload.forEach((asset, idx) => {
                if (!asset.driveFileId) return;
                const key = `${asset.type}:${asset.driveFileId}`;
                if (!uniqueMediaMap.has(key)) {
                    uniqueMediaMap.set(key, {
                        key,
                        driveFileId: asset.driveFileId,
                        assetType: asset.type,
                        fileName: plan.plannedNames[idx],
                        displayName: asset.name || plan.plannedNames[idx],
                    });
                }
            });
        }
        // Upload videos first (1 at a time) so Meta processes earlier videos in
        // the background while later videos and images finish uploading.
        const uniqueVideos = [...uniqueMediaMap.values()].filter(m => m.assetType === 'video');
        const uniqueImages = [...uniqueMediaMap.values()].filter(m => m.assetType === 'image');
        const mediaTotal = uniqueVideos.length + uniqueImages.length;

        // Initialize progress tracking
        const createsAdSet = settings.targetType === 'new' ||
            (settings.targetType === 'existing' && settings.adSetMode === 'new');
        setPublishProgress({
            currentStep: settings.targetType === 'new' ? 'campaign' : createsAdSet ? 'adSet' : (mediaTotal > 0 ? 'assets' : 'ads'),
            campaignStatus: settings.targetType === 'new' ? 'pending' : 'done',
            adSetStatus: createsAdSet ? 'pending' : 'done',
            assetsStatus: mediaTotal > 0 ? 'pending' : 'done',
            mediaTotal,
            mediaCompleted: 0,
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

                const adSetRes = await pacer.run(META_CALL_POINTS.createCampaignOrAdSet, () => authedFetch('/api/meta/adset', {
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
                }));

                const adSetData = await adSetRes.json().catch(() => ({ error: `Ad set request failed (${adSetRes.status})` }));
                if (!adSetRes.ok || !adSetData.success) {
                    console.error('Ad Set creation failed:', JSON.stringify(adSetData, null, 2));
                    throw new Error(classifyPublishError(adSetData));
                }

                recoveredFromNewCampaignRef.current = false;
                targetAdSetId = adSetData.adSetId;
                setPublishProgress(prev => prev ? {
                    ...prev,
                    currentStep: mediaTotal > 0 ? 'assets' : 'ads',
                    adSetStatus: 'done',
                } : prev);
            } else if (settings.targetType === 'existing') {
                targetAdSetId = settings.existingAdSetId || null;
            } else {
                // NEW CAMPAIGN FLOW: Create campaign and ad set first
                setPublishProgress(prev => prev ? { ...prev, currentStep: 'campaign', campaignStatus: 'in-progress' } : prev);

                const campaignRes = await pacer.run(META_CALL_POINTS.createCampaignOrAdSet, () => authedFetch('/api/meta/campaign', {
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
                }));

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
                const adSetRes = await pacer.run(META_CALL_POINTS.createCampaignOrAdSet, () => authedFetch('/api/meta/adset', {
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
                }));

                const adSetData = await adSetRes.json().catch(() => ({ error: `Ad set request failed (${adSetRes.status})` }));
                if (!adSetRes.ok || !adSetData.success) {
                    console.error('Ad Set creation failed - Full Response:', JSON.stringify(adSetData, null, 2));
                    throw new Error(classifyPublishError(adSetData));
                }

                targetAdSetId = adSetData.adSetId;

                setPublishProgress(prev => prev ? {
                    ...prev,
                    currentStep: mediaTotal > 0 ? 'assets' : 'ads',
                    adSetStatus: 'done'
                } : prev);
            }

            if (!targetAdSetId) {
                throw new Error('No ad set available. Please select an existing ad set or configure a new campaign.');
            }

            const urlParameters = globalSettings.urlParameters || '';

            // Drive renames run AFTER Meta confirms an ad so failed publishes
            // never leave Drive files renamed; shared files still rename once.
            const renameClaims = new Set<string>();

            // Each unique Drive file uploads once in Phase 1 before any ad is created.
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
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const noteRateLimit = (data: any) => {
                if (isMetaRateLimit(data?.errorCode ?? data?.details?.code) || looksRateLimited(data?.error)) {
                    rateLimitedRef.current = true;
                }
            };

            const transferResults = new Map<string, Transfer>();
            const uploadMediaJob = async (job: MediaUploadJob): Promise<void> => {
                if (abortPublishRef.current || rateLimitedRef.current || driveAuthExpiredRef.current) return;
                setPublishProgress(prev => prev ? {
                    ...prev,
                    currentStep: 'assets',
                    assetsStatus: 'in-progress',
                    currentMediaName: job.displayName,
                    currentMediaType: job.assetType,
                } : prev);

                let result: Transfer;
                try {
                    if (!driveAccessToken) {
                        result = { success: false, error: 'Google Drive not connected' };
                    } else {
                        const points = job.assetType === 'video' ? META_CALL_POINTS.videoUpload : META_CALL_POINTS.upload;
                        const res = await pacer.run(points, () => authedFetch('/api/meta/upload/from-drive', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            signal: publishAbortRef.current?.signal,
                            body: JSON.stringify({
                                googleAccessToken: driveAccessToken,
                                adAccountId: metaConnection.selectedAdAccountId,
                                driveFileId: job.driveFileId,
                                assetType: job.assetType,
                                fileName: job.fileName,
                            }),
                        }));
                        if (res.status === 401) {
                            driveAuthExpiredRef.current = true;
                        }
                        const data = (await res.json().catch(() => ({
                            success: false,
                            error: `Upload request failed (${res.status})`,
                        }))) as Transfer;
                        result = { ...data, httpStatus: res.status };
                    }
                } catch (err) {
                    result = {
                        success: false,
                        error: abortPublishRef.current ? 'Stopped' : (err instanceof Error ? err.message : 'Transfer failed'),
                    };
                }

                if (!result.success) {
                    noteRateLimit(result);
                }
                transferResults.set(job.key, result);
                setPublishProgress(prev => prev ? {
                    ...prev,
                    mediaCompleted: (prev.mediaCompleted ?? 0) + 1,
                } : prev);
            };

            // ── Phase 1: Upload all unique media (videos serially, then images 2 at a time) ──
            if (mediaTotal > 0) {
                setPublishProgress(prev => prev ? {
                    ...prev,
                    currentStep: 'assets',
                    assetsStatus: 'in-progress',
                    mediaCompleted: 0,
                } : prev);

                const stopPhase1 = () => abortPublishRef.current || rateLimitedRef.current || driveAuthExpiredRef.current;
                if (uniqueVideos.length > 0 && !stopPhase1()) {
                    await runPool(uniqueVideos, VIDEO_UPLOAD_CONCURRENCY, uploadMediaJob, stopPhase1);
                }
                if (uniqueImages.length > 0 && !stopPhase1()) {
                    await runPool(uniqueImages, IMAGE_UPLOAD_CONCURRENCY, uploadMediaJob, stopPhase1);
                }

                setPublishProgress(prev => prev ? {
                    ...prev,
                    assetsStatus: abortPublishRef.current ? 'stopped' : 'done',
                    currentMediaName: undefined,
                    currentMediaType: undefined,
                } : prev);
            }

            // One video checker for Phase 2: asks Meta about one video per tick
            // (1 Graph call returning status + thumbnails) and caches answers per batch.
            const batchSignal = publishAbortRef.current?.signal;
            const videoChecker = createVideoChecker({
                stopReason: () => (abortPublishRef.current ? 'stopped' : rateLimitedRef.current ? 'rate-limited' : null),
                wait: ms => new Promise<void>(resolve => {
                    const timer = setTimeout(resolve, ms);
                    batchSignal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
                }),
                check: async (videoId): Promise<VideoCheck> => {
                    const res = await pacer.run(META_CALL_POINTS.videoCheck, () => authedFetch('/api/meta/video-ready', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        signal: batchSignal,
                        body: JSON.stringify({ videoIds: [videoId] }),
                    }));
                    const data = await res.json().catch(() => ({ error: `Video check failed (${res.status})` }));
                    const video = data?.videos?.[0];
                    if (video?.status === 'ready') return { status: 'ready', thumbnailUrl: video.thumbnailUrl ?? null };
                    if (video?.status === 'processing') return { status: 'processing' };
                    if (video?.status === 'error') return { status: 'error' };
                    noteRateLimit(data);
                    return { status: 'failed', data, rateLimited: rateLimitedRef.current };
                },
            });

            // ── Phase 2: Publish each ad serially using Phase 1's uploaded media ──
            const publishOneAd = async (plan: PlannedAd): Promise<AdPublishResult> => {
                const { ad, adName, destinationUrl, callToAction, isCarousel, isMultiMedia, isSingle, assetsToUpload, stackOf, plannedNames, preError } = plan;
                setPublishProgress(prev => prev ? {
                    ...prev,
                    currentStep: 'ads',
                    currentAdName: adName,
                    currentAdStage: undefined,
                    adsInFlight: 1,
                } : prev);

                try {
                    if (preError) return preError;

                    const imageHashes: string[] = [];
                    const videoIds: string[] = [];
                    const orderedCards: Array<{ type: 'image' | 'video'; name?: string; hash?: string; videoId?: string; width?: number; height?: number; stack?: number }> = [];
                    let transferError: string | undefined;
                    let transferErrorDetail: string | undefined;

                    assetsToUpload.forEach((asset, assetIndex) => {
                        if (!asset.driveFileId) {
                            console.warn('Asset missing driveFileId:', asset.id);
                            return;
                        }
                        const key = `${asset.type}:${asset.driveFileId}`;
                        const transferData = transferResults.get(key);
                        const stack = stackOf.get(assetIndex)?.index;
                        if (transferData?.success && transferData.type === 'image' && transferData.hash) {
                            orderedCards.push({ type: 'image', name: asset.name, hash: transferData.hash, ...asset.dimensions, stack });
                            imageHashes.push(transferData.hash);
                            return;
                        }
                        if (transferData?.success && transferData.type === 'video' && transferData.videoId) {
                            orderedCards.push({ type: 'video', name: asset.name, videoId: transferData.videoId, ...asset.dimensions, stack });
                            videoIds.push(transferData.videoId);
                            return;
                        }
                        if (transferData) {
                            console.error('Drive-to-Meta transfer failed:', transferData.error);
                            noteRateLimit(transferData);
                            transferError ??= rawPublishError(transferData);
                            transferErrorDetail ??= classifyPublishError(transferData);
                        }
                    });

                    if (abortPublishRef.current) {
                        return {
                            rowId: ad.id,
                            adName,
                            success: false,
                            error: 'Stopped before publishing',
                            errorDetail: 'You stopped the batch before this ad was published. Publish it again to finish.',
                        };
                    }

                    if (driveAuthExpiredRef.current && orderedCards.length < assetsToUpload.length) {
                        return {
                            rowId: ad.id,
                            adName,
                            success: false,
                            error: transferError ?? 'Google Drive session expired',
                            errorDetail: 'Your Google Drive sign-in expired mid-batch. Reconnect Drive and publish the remaining ads.',
                        };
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

                    const primaryTexts = (isCarousel
                        ? (ad.slots.primaryTexts || []).slice(0, 1)
                        : (ad.slots.primaryTexts || []))
                        .map(getPublishSlotText)
                        .filter((t): t is string => t !== null && t.trim() !== '');

                    // Carousel headlines pair by position — pad to orderedCards.length with ''
                    const rawCarouselHeadlines = (ad.slots.headlines || [])
                        .slice(0, orderedCards.length)
                        .map(s => (getPublishSlotText(s) || '').trim());
                    while (isCarousel && rawCarouselHeadlines.length < orderedCards.length) {
                        rawCarouselHeadlines.push('');
                    }
                    const headlines = isCarousel
                        ? rawCarouselHeadlines
                        : (ad.slots.headlines || [])
                            .map(getPublishSlotText)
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

                    // Wait for this ad's videos (most are already ready from Phase 1's background processing).
                    // Their thumbnails go to the publish route so it doesn't read the videos again.
                    const uniqueVideoIds = [...new Set(videoIds)];
                    const videoThumbnails: Record<string, string> = {};
                    if (uniqueVideoIds.length > 0) {
                        setPublishProgress(prev => prev ? { ...prev, currentAdStage: 'checking-video' } : prev);
                        const readinessChecks = await Promise.all(uniqueVideoIds.map(id => videoChecker.ready(id)));
                        readinessChecks.forEach((r, i) => {
                            if (!r.ok) noteRateLimit(r.data);
                            else if (r.thumbnailUrl) videoThumbnails[uniqueVideoIds[i]] = r.thumbnailUrl;
                        });
                        const failedReady = readinessChecks.find(r => !r.ok);
                        if (failedReady && !failedReady.ok && failedReady.stopped) {
                            return {
                                rowId: ad.id,
                                adName,
                                success: false,
                                error: 'Stopped before publishing',
                                errorDetail: 'You stopped the batch while Meta was still processing this ad\'s video. Publish it again to finish.',
                            };
                        }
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

                    if (abortPublishRef.current) {
                        return {
                            rowId: ad.id,
                            adName,
                            success: false,
                            error: 'Stopped before publishing',
                            errorDetail: 'You stopped the batch before this ad was sent to Meta. Publish it again to finish.',
                        };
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

                    setPublishProgress(prev => prev ? { ...prev, currentAdStage: 'creating-ad' } : prev);
                    const selectedPage = metaConnection.pages?.find(p => p.id === metaConnection.selectedPageId);
                    let publishData;
                    for (let ask = 0; ; ask++) {
                        if (abortPublishRef.current || (ask > 0 && rateLimitedRef.current)) {
                            break;
                        }
                        const publishRes = await pacer.run(META_CALL_POINTS.createAd, () => authedFetch('/api/meta/publish/ad', {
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
                                videoThumbnails,
                            }),
                        }));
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
                        // Persist each successful ad immediately (before the Drive renames)
                        // so closing/reloading mid-batch never loses lastPublishedAt.
                        if (onPublishComplete && !reportedRowIds.has(ad.id)) {
                            reportedRowIds.add(ad.id);
                            onPublishComplete([successResult]);
                        }

                        // Rename Drive files only after Meta confirms the ad; each file renames at most once per batch.
                        if (driveAccessToken) {
                            const toRename: Array<{ fileId: string; newName: string }> = [];
                            assetsToUpload.forEach((asset, idx) => {
                                if (asset.driveFileId && !renameClaims.has(asset.driveFileId)) {
                                    renameClaims.add(asset.driveFileId);
                                    toRename.push({ fileId: asset.driveFileId, newName: plannedNames[idx] });
                                }
                            });
                            if (toRename.length > 0) {
                                setPublishProgress(prev => prev ? { ...prev, currentAdStage: 'renaming' } : prev);
                                await Promise.allSettled(
                                    toRename.map(async ({ fileId, newName }) => {
                                        try {
                                            const renameRes = await authedFetch('/api/drive/rename', {
                                                method: 'POST',
                                                headers: { 'Content-Type': 'application/json' },
                                                body: JSON.stringify({
                                                    googleAccessToken: driveAccessToken,
                                                    fileId,
                                                    newName,
                                                }),
                                            });
                                            if (!renameRes.ok) {
                                                console.warn('File rename returned non-OK:', renameRes.status);
                                            }
                                        } catch (renameError) {
                                            console.warn('File rename failed (continuing anyway):', renameError);
                                        }
                                    })
                                );
                            }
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
                        adName,
                        success: false,
                        error: adError instanceof Error ? adError.message : 'Unknown error',
                        errorDetail: 'Publishing failed unexpectedly. Check your connection and try again.',
                    };
                } finally {
                    setPublishProgress(prev => prev ? {
                        ...prev,
                        adsInFlight: 0,
                        adsCompleted: prev.adsCompleted + 1,
                    } : prev);
                }
            };

            if (!abortPublishRef.current) {
                setPublishProgress(prev => prev ? { ...prev, currentStep: 'ads', adsCompleted: 0, adsInFlight: 0 } : prev);

                const settled = await runPool(
                    plannedAds,
                    PUBLISH_CONCURRENCY,
                    publishOneAd,
                    () => abortPublishRef.current || rateLimitedRef.current || driveAuthExpiredRef.current,
                );
                settled.forEach((r, i) => {
                    if (r) results.push(r);
                    else if (driveAuthExpiredRef.current && !abortPublishRef.current) {
                        const ad = ads[i];
                        results.push({
                            rowId: ad.id,
                            adName: ad.generatedAdName || ad.angleName || `Ad ${ad.id.slice(0, 6)}`,
                            success: false,
                            error: 'Not started: Google Drive session expired',
                            errorDetail: 'Your Google Drive sign-in expired mid-batch. Reconnect Drive and publish the remaining ads.',
                        });
                    } else if (rateLimitedRef.current && !abortPublishRef.current) {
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
            }

            setPublishResults(results);

            const wasStopped = abortPublishRef.current;
            setPublishProgress(prev => prev ? {
                ...prev,
                currentStep: wasStopped ? 'stopped' : 'complete',
                adsCompleted: results.length,
                adsInFlight: 0,
                currentAdName: undefined,
                currentAdStage: undefined,
                currentMediaName: undefined,
                currentMediaType: undefined,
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
        driveAuthExpiredRef.current = false;
        publishAbortRef.current?.abort();
        publishAbortRef.current = null;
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
                                    onClick={() => {
                                        abortPublishRef.current = true;
                                        publishAbortRef.current?.abort();
                                        setIsStopping(true);
                                    }}
                                    disabled={isStopping}
                                    className="flex items-center gap-2 px-4 py-2 rounded-lg bg-red-500/20 text-red-400 border border-red-500/30 hover:bg-red-500/30 hover:text-red-300 transition-colors font-medium text-sm disabled:opacity-60"
                                >
                                    <StopCircle className="w-4 h-4" />
                                    {isStopping ? 'Stopping...' : 'Stop Publishing'}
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
