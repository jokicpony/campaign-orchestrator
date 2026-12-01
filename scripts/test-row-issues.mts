/**
 * Offline checks for the ready check (what still stops an ad from publishing).
 * Run: node --experimental-strip-types --no-warnings scripts/test-row-issues.mts
 */
import assert from 'node:assert/strict';
import { ISSUE_CAROUSEL_MIN_CARDS, ISSUE_PRIMARY_TEXT_MAX, rowIssues } from '../src/lib/rowIssues.ts';
import { CAROUSEL_MIN_CARDS } from '../src/types/ad-types.ts';
import type { AdRow, SlotItem } from '../src/types/index.ts';

assert.equal(ISSUE_CAROUSEL_MIN_CARDS, CAROUSEL_MIN_CARDS);
// META_CHAR_LIMITS lives in src/types/index.ts, which Node can't load; tsc checks it (rowIssues.ts)

const slot = (text: string, localText?: string): SlotItem => ({
    id: text, masterItem: { id: text, text, type: 'headline', source: 'manual', createdAt: new Date() },
    localText, isCustomized: localText !== undefined,
} as SlotItem);
const imgAsset = { id: 'a', type: 'image' } as AdRow['assets'][number];
const vidAsset = { id: 'v', type: 'video' } as AdRow['assets'][number];
const row = (over: Partial<AdRow> = {}): AdRow => ({
    id: 'r', assets: [imgAsset], angleName: 'Angle', generatedAdName: 'P_Angle_Multi', adType: 'multi_media',
    slots: { primaryTexts: [slot('Text'), null, null, null, null], headlines: [slot('Head'), null, null, null, null], destinationUrl: 'https://example.com/product' },
    createdAt: new Date(), updatedAt: new Date(), ...over,
} as AdRow);
const fields = (r: AdRow) => rowIssues(r).map(i => i.field);

// A complete ad is ready
assert.deepEqual(rowIssues(row()), []);

// A new row: everything is missing, in fix order
assert.deepEqual(fields(row({ adType: undefined, assets: [], angleName: '', generatedAdName: undefined,
    slots: { primaryTexts: [null, null, null, null, null], headlines: [null, null, null, null, null], destinationUrl: null } })),
['type', 'assets', 'name', 'url', 'primary', 'headline']);

// An angle without a type isn't reported as a missing name twice
assert.deepEqual(fields(row({ adType: undefined, generatedAdName: undefined })), ['type']);
assert.deepEqual(rowIssues(row({ generatedAdName: undefined })), [{ field: 'name', text: 'No ad name yet' }]);

// Destination URL must be present and http(s)
assert.deepEqual(rowIssues(row({ slots: { primaryTexts: [slot('Text')], headlines: [slot('Head')], destinationUrl: null } })),
    [{ field: 'url', text: 'Add a destination URL' }]);
assert.deepEqual(fields(row({ slots: { primaryTexts: [slot('Text')], headlines: [slot('Head')], destinationUrl: 'javascript:alert(1)' } })), ['url']);
assert.deepEqual(fields(row({ slots: { primaryTexts: [slot('Text')], headlines: [slot('Head')], destinationUrl: 'not-a-url' } })), ['url']);

// Single Image / Single Video lead asset must match ad type
assert.deepEqual(rowIssues(row({ adType: 'single_image', assets: [vidAsset] })),
    [{ field: 'assets', text: 'Single Image needs an image first' }]);
assert.deepEqual(rowIssues(row({ adType: 'single_video', assets: [imgAsset] })),
    [{ field: 'assets', text: 'Single Video needs a video first' }]);
assert.deepEqual(rowIssues(row({ adType: 'single_video', assets: [vidAsset] })), []);

// Carousel: needs 2 cards, publishes only primary text 1, and needs headline 1
const car = row({ adType: 'carousel' });
assert.deepEqual(rowIssues(car), [{ field: 'assets', text: 'Carousel needs 2+ cards' }]);
assert.deepEqual(fields(row({ adType: 'carousel', assets: [imgAsset, imgAsset],
    slots: { primaryTexts: [null, slot('ignored'), null, null, null], headlines: [null, slot('Card 2')], destinationUrl: 'https://example.com' } })),
['primary', 'headline']);

// Over Meta's limit, counting the customized text
const long = 'x'.repeat(ISSUE_PRIMARY_TEXT_MAX + 1);
assert.deepEqual(rowIssues(row({ slots: { primaryTexts: [slot('Text'), slot('short', long)], headlines: [slot('Head')], destinationUrl: 'https://example.com' } })),
    [{ field: 'primary', text: 'Primary text 2 is over 2,200' }]);
assert.deepEqual(rowIssues(row({ slots: { primaryTexts: [slot(long, 'fixed')], headlines: [slot('Head')], destinationUrl: 'https://example.com' } })), []);

console.log('row issues: ok');
