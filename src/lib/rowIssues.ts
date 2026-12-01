import type { AdRow, SlotItem } from '@/types';

/**
 * What still stops an ad from publishing cleanly, in the order to fix it.
 * Build shows it as one "N to fix" badge beside the ad name (each item jumps
 * to its field), the Focus ad picker as a dot, and Review beside the status.
 * Kept pure (no value imports) so `npm test` can run it in Node.
 */
export type RowIssueField = 'type' | 'assets' | 'name' | 'url' | 'primary' | 'headline';

export interface RowIssue {
    field: RowIssueField;
    text: string;
}

// Same values as CAROUSEL_MIN_CARDS (the test checks) and META_CHAR_LIMITS.primaryTextMax (tsc checks below)
export const ISSUE_CAROUSEL_MIN_CARDS = 2;
export const ISSUE_PRIMARY_TEXT_MAX = 2200 as const;

const textOf = (slot: SlotItem | null) => (slot ? (slot.isCustomized ? slot.localText ?? '' : slot.masterItem.text) : '');

export function rowIssues(row: Pick<AdRow, 'adType' | 'assets' | 'slots' | 'angleName' | 'generatedAdName'>): RowIssue[] {
    const issues: RowIssue[] = [];
    const carousel = row.adType === 'carousel';
    if (!row.adType) issues.push({ field: 'type', text: 'Pick an ad type' });
    if (row.assets.length === 0) issues.push({ field: 'assets', text: 'Add creative' });
    else if (carousel && row.assets.length < ISSUE_CAROUSEL_MIN_CARDS) {
        issues.push({ field: 'assets', text: `Carousel needs ${ISSUE_CAROUSEL_MIN_CARDS}+ cards` });
    } else if (row.adType === 'single_image' && row.assets[0].type !== 'image') {
        issues.push({ field: 'assets', text: 'Single Image needs an image first' });
    } else if (row.adType === 'single_video' && row.assets[0].type !== 'video') {
        issues.push({ field: 'assets', text: 'Single Video needs a video first' });
    }

    if (!row.angleName?.trim()) issues.push({ field: 'name', text: 'Add an angle name' });
    else if (row.adType && !row.generatedAdName) issues.push({ field: 'name', text: 'No ad name yet' });

    const rawUrl = row.slots.destinationUrl?.trim() ?? '';
    if (!rawUrl) {
        issues.push({ field: 'url', text: 'Add a destination URL' });
    } else {
        try {
            const parsed = new URL(rawUrl);
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
                issues.push({ field: 'url', text: 'URL must start with http:// or https://' });
            }
        } catch {
            issues.push({ field: 'url', text: 'Destination URL is not valid' });
        }
    }

    // Carousels publish one primary text and pair headline N with card N
    const texts = (carousel ? row.slots.primaryTexts.slice(0, 1) : row.slots.primaryTexts).map(textOf);
    if (!texts.some(t => t.trim())) issues.push({ field: 'primary', text: 'Add primary text' });
    texts.forEach((t, i) => {
        if (t.length > ISSUE_PRIMARY_TEXT_MAX) {
            issues.push({ field: 'primary', text: `${carousel ? 'Primary text' : `Primary text ${i + 1}`} is over ${ISSUE_PRIMARY_TEXT_MAX.toLocaleString('en-US')}` });
        }
    });
    if (carousel ? !textOf(row.slots.headlines[0]).trim() : !row.slots.headlines.some(s => textOf(s).trim())) {
        issues.push({ field: 'headline', text: carousel ? 'Fill Headline 1' : 'Add a headline' });
    }
    return issues;
}

// Fails to compile if META_CHAR_LIMITS.primaryTextMax changes without this file
type PrimaryMax = typeof import('@/types').META_CHAR_LIMITS.primaryTextMax;
const PRIMARY_MAX_MATCHES: PrimaryMax = ISSUE_PRIMARY_TEXT_MAX;
void PRIMARY_MAX_MATCHES;
