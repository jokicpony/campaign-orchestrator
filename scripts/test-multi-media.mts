/**
 * Offline checks for src/lib/meta/multiMedia.ts (stacking + payload builder).
 * No network. Run: node --experimental-strip-types --no-warnings scripts/test-multi-media.mts
 */
import assert from 'node:assert/strict';
import {
    buildMediaSourcingSpec,
    buildPlacementSpec,
    buildStacks,
    publishedAssets,
    SINGLE_MAX_SIZES,
    singleAdSizes,
    looseStackKey,
    normalizeMediaItems,
    stackKey,
    variantTypeFor,
    type StackableAsset,
} from '../src/lib/meta/multiMedia.ts';
import { retireFlexible, SINGLE_MAX_ASSETS, STANDARDIZED_AD_TYPES } from '../src/types/ad-types.ts';

const sq = { width: 1080, height: 1080 };
const tall = { width: 1080, height: 1920 };
const fourFive = { width: 1080, height: 1350 };
const wide = { width: 1200, height: 628 };
const img = (name: string, dimensions?: { width: number; height: number }): StackableAsset => ({ type: 'image', name, dimensions });
const vid = (name: string, dimensions?: { width: number; height: number }): StackableAsset => ({ type: 'video', name, dimensions });
const stacks = (assets: StackableAsset[]) => buildStacks(assets).map(s => s.members);

// Shape comes from pixels
assert.equal(variantTypeFor(1080, 1920), 'FULLSCREEN_VERTICAL');
assert.equal(variantTypeFor(1080, 1350), 'VERTICAL');
assert.equal(variantTypeFor(1080, 1080), 'SQUARE');
assert.equal(variantTypeFor(1200, 628), 'HORIZONTAL');
assert.equal(variantTypeFor(undefined, 1080), undefined);

// Exact keys: orientation tags stripped
for (const n of ['Toast_1x1', 'Toast_9x16', 'Toast 9-16', 'Toast_16:9', 'Toast_4x5', 'Toast_1.91x1', 'Toast 1080x1920', 'toast_SQ', 'Toast-Story', 'Toast_9x16.png']) {
    assert.equal(stackKey(n), 'toast', n);
}
// …but not things that merely look like numbers
assert.equal(stackKey('Launch 10:30'), 'launch_10:30');
assert.equal(stackKey('Toast_1-2'), 'toast_1_2');
assert.equal(stackKey('Hat.v2'), 'hat_v2'); // ".v2" isn't mistaken for an extension

// Loose keys: version words ignored; numbered/renamed files never loosely pair
assert.equal(looseStackKey('Picnic_V1'), looseStackKey('Picnic-v2-final'));
assert.equal(looseStackKey('Beach_Version 2'), looseStackKey('Beach_final'));
assert.equal(looseStackKey('AdName_2'), undefined);
assert.notEqual(looseStackKey('Untitled design'), looseStackKey('Untitled design (1)'));

// Stacking
assert.deepEqual(stacks([img('Picnic_1x1', sq), img('Mug_1x1', sq), vid('Toast_9x16', tall), img('Picnic_9x16', tall), img('Mug_9x16', tall), img('NoDims')]),
    [[0, 3], [1, 4], [2], [5]]);
assert.deepEqual(stacks([img('Toast 1x1', sq), img('Toast_1x1', sq)]), [[0], [1]]); // one per shape
assert.deepEqual(stacks([img('Picnic_V1', sq), img('Mug_V1', sq), img('Picnic_V2', tall), img('Mug_V2', tall)]), [[0, 2], [1, 3]]);
assert.deepEqual(stacks([img('Picnic_V1_1x1', sq), img('Picnic_V2_1x1', sq), img('Picnic_V1_9x16', tall), img('Picnic_V2_9x16', tall)]), [[0, 2], [1, 3]]);
assert.deepEqual(stacks([img('Toast_V1_1x1', sq), img('Toast_V1_9x16', tall), img('Toast_V2', fourFive)]), [[0, 1], [2]]); // loose never joins exact
assert.deepEqual(stacks([img('Toast_1x1', sq), img('Toast_4x5', fourFive), img('Toast_9x16', tall), img('Toast_wide', wide)]), [[0, 1, 2, 3]]);
assert.deepEqual(stacks([img('$P_Gift_$Multi_1_1x1', sq), img('$P_Gift_$Multi_1_9x16', tall), img('$P_Gift_$Multi_2_1x1', sq), img('$P_Gift_$Multi_3_9x16', tall)]), [[0, 1], [2], [3]]);
assert.deepEqual(stacks([img('Summer_Toast_V1_Multi_1', sq), img('Summer_Toast_V2_Multi_1', tall)]), [[0], [1]]);
assert.deepEqual(stacks([img('Untitled design', sq), img('Untitled design (1)', tall)]), [[0], [1]]);

// Input normalization: malformed dropped, dedupe BEFORE the 10 cap
const norm = normalizeMediaItems([null, { type: 'gif', hash: 'x' }, { type: 'image', hash: 'a' }, { type: 'image', hash: 'a' },
    ...Array.from({ length: 10 }, (_, i) => ({ type: 'image', hash: `h${i}` }))]);
assert.equal(norm.droppedInvalid, 2);
assert.equal(norm.droppedDuplicates, 1);
assert.equal(norm.items.length, 10);
assert.equal(norm.items[0].hash, 'a');
assert.equal(normalizeMediaItems('nope').items.length, 0);

// Payload: stacks share a group_id, images of a stack stay adjacent, videos plain
const built = buildMediaSourcingSpec({
    items: [
        { type: 'image', hash: 'a', ...sq, stack: 0 },
        { type: 'image', hash: 'b', ...sq, stack: 1 },
        { type: 'video', videoId: 'v', thumbnailUrl: 'https://t', stack: 2 },
        { type: 'image', hash: 'c', ...tall, stack: 0 },
        { type: 'image', hash: 'a', ...sq, stack: 0 }, // duplicate
    ],
    primaryTexts: ['p1', 'p2'],
    headlines: ['h1'],
});
const images = (built.spec as { images: Array<Record<string, unknown>> }).images;
const videos = (built.spec as { videos: Array<Record<string, unknown>> }).videos;
assert.deepEqual(images.map(i => i.hash), ['a', 'c', 'b']);
assert.equal(images[0].group_id, images[1].group_id);
assert.notEqual(images[0].group_id, images[2].group_id);
assert.deepEqual(images[1].variant_types, ['FULLSCREEN_VERTICAL']);
assert.equal(images[0].source, 'multi_media');
assert.equal(videos[0].original_video_id, 'v');
assert.equal(videos[0].group_id, undefined);
assert.equal(built.items[0].hash, 'a'); // primary preserved
assert.equal(built.groupCount, 2);
assert.equal(built.droppedDuplicates, 1);

// Flexible was retired: saved rows open as Multi-Media, and it isn't offered
assert.equal(retireFlexible({ id: 'r', adType: 'flexible' }).adType, 'multi_media');
assert.equal(retireFlexible({ id: 'r', adType: 'carousel' }).adType, 'carousel');
const untyped = { id: 'r' };
assert.equal(retireFlexible(untyped), untyped);
assert.ok(!STANDARDIZED_AD_TYPES.some(t => (t.id as string) === 'flexible'));

// Single Image / Single Video sizes: one per shape, up to 3, first leads
const placements = (assets: StackableAsset[]) => singleAdSizes(assets).sizes.map(s => `${s.asset.name}:${s.placement}`);
assert.equal(SINGLE_MAX_SIZES, SINGLE_MAX_ASSETS);
assert.ok(STANDARDIZED_AD_TYPES.filter(t => t.id.startsWith('single_')).every(t => t.maxAssets === SINGLE_MAX_SIZES));
assert.deepEqual(placements([img('A', fourFive)]), ['A:all']);
assert.deepEqual(placements([img('A', fourFive), img('B', tall)]), ['A:feed_default', 'B:vertical']);
assert.deepEqual(placements([img('A', sq), img('B', tall)]), ['A:feed_default', 'B:vertical']);
assert.deepEqual(placements([img('A', tall), img('B', fourFive), img('C', sq)]), ['A:vertical', 'B:feed', 'C:default']);
// 9:16 is the feed fallback before wide
assert.deepEqual(placements([img('A', tall), img('B', wide)]), ['A:feed_default', 'B:wide']);
assert.deepEqual(placements([img('A', fourFive), img('B', wide)]), ['A:feed_default', 'B:wide']);
{
    const { sizes, skipped } = singleAdSizes([img('A', sq), img('B', sq), vid('C', tall), img('D'), img('E', tall), img('F', fourFive), img('G', wide)]);
    assert.deepEqual(sizes.map(s => s.asset.name), ['A', 'E', 'F']);
    assert.deepEqual(skipped.map(s => `${s.asset.name}:${s.reason}`), [
        'B:same shape as A', 'C:images only', 'D:no size info', 'G:3 sizes at most',
    ]);
}
// A lead without size info publishes alone
assert.deepEqual(singleAdSizes([img('A'), img('B', tall)]).sizes.map(s => s.asset.name), ['A']);
// publishedAssets: single ads publish their sizes, others everything
assert.deepEqual(publishedAssets('single_image', [img('A', sq), img('B', sq), img('C', tall)]).map(a => a.name), ['A', 'C']);
assert.equal(publishedAssets('multi_media', [img('A', sq), img('B', sq)]).length, 2);

// Placement rules for a sized single ad: a rule per named placement, then a catch-all
type Rule = { customization_spec: Record<string, string[]>; video_label?: { name: string }; image_label?: { name: string }; priority: number };
type Spec = {
    optimization_type: string; ad_formats: string[]; call_to_action_types: string[]; bodies: unknown[];
    videos?: Array<{ video_id: string; thumbnail_url: string; adlabels: Array<{ name: string }> }>;
    images?: Array<{ hash: string; adlabels: Array<{ name: string }> }>;
    asset_customization_rules: Rule[];
};
{
    const spec = buildPlacementSpec({
        type: 'video',
        media: [
            { id: '1', thumbnailUrl: 't1', placement: 'vertical' },
            { id: '2', thumbnailUrl: 't2', placement: 'feed' },
            { id: '3', thumbnailUrl: 't3', placement: 'default' },
        ],
        primaryTexts: ['p1', 'p2'], headlines: ['h1'], link: 'https://x.test', callToAction: 'SHOP_NOW',
    }) as unknown as Spec;
    assert.equal(spec.optimization_type, 'PLACEMENT');
    assert.deepEqual(spec.ad_formats, ['SINGLE_VIDEO']);
    assert.deepEqual(spec.videos!.map(v => v.adlabels[0].name), ['size_1', 'size_2', 'size_3']);
    assert.equal(spec.videos![0].thumbnail_url, 't1');
    const rules = spec.asset_customization_rules;
    assert.equal(rules.length, 3);
    assert.deepEqual(rules[0].customization_spec.instagram_positions, ['story', 'reels']);
    assert.equal(rules[0].video_label!.name, 'size_1');
    assert.deepEqual(rules[1].customization_spec.facebook_positions, ['feed']);
    assert.deepEqual(rules[2].customization_spec, {});
    assert.equal(rules[2].video_label!.name, 'size_3');
    assert.deepEqual(rules.map(r => r.priority), [1, 2, 3]);
    // Every text carries every rule's label; each rule names its own (Ads Manager's shape)
    const bodies = spec.bodies as Array<{ text: string; adlabels: Array<{ name: string }> }>;
    assert.deepEqual(bodies.map(b => b.text), ['p1', 'p2']);
    for (const b of bodies) assert.deepEqual(b.adlabels.map(l => l.name), ['body_r1', 'body_r2', 'body_r3']);
    const r = rules as unknown as Array<{ body_label: { name: string }; title_label: { name: string } }>;
    assert.deepEqual(r.map(x => x.body_label.name), ['body_r1', 'body_r2', 'body_r3']);
    assert.deepEqual(r.map(x => x.title_label.name), ['title_r1', 'title_r2', 'title_r3']);
    assert.deepEqual(spec.call_to_action_types, ['SHOP_NOW']);
}
{
    // Images: two sizes, the feed size is also the catch-all
    const spec = buildPlacementSpec({
        type: 'image',
        media: [{ id: 'h1', placement: 'feed_default' }, { id: 'h2', placement: 'vertical' }],
        primaryTexts: ['p'], headlines: ['h'], link: 'l', callToAction: 'LEARN_MORE',
    }) as unknown as Spec;
    assert.deepEqual(spec.ad_formats, ['SINGLE_IMAGE']);
    assert.deepEqual(spec.images!.map(i => i.hash), ['h1', 'h2']);
    assert.equal(spec.videos, undefined);
    const rules = spec.asset_customization_rules;
    assert.equal(rules.length, 2);
    assert.equal(rules[0].image_label!.name, 'size_2');
    assert.deepEqual(rules[1].customization_spec, {});
    assert.equal(rules[1].image_label!.name, 'size_1');
}

console.log('multi-media checks passed');
