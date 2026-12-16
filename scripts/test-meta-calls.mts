/**
 * Offline checks for how the publish flow spends Meta's rate limit: the
 * batch's video checker (how many checks a wait costs; a stuck video, a
 * failed video, a rate limit or a Stop each end the right waits) and the
 * usage headers we log. No network; the clock is fake.
 * Run: node --experimental-strip-types --no-warnings scripts/test-meta-calls.mts
 */
import assert from 'node:assert/strict';
import { createVideoChecker, type VideoCheck } from '../src/lib/meta/videoChecker.ts';
import { readMetaUsage } from '../src/lib/meta/metaUsage.ts';
import {
    createMetaPacer,
    getRememberedMetaUsage,
    META_CALL_POINTS,
    noteUsageFromResponse,
    PACE_PCT,
    parseUsageHeader,
    rememberMetaUsage,
} from '../src/lib/meta/metaPacer.ts';

function harness(readyAt: Record<string, number | 'never' | 'error'>, extra: {
    failFirst?: string[];
    rateLimitAt?: number;
    stopAt?: number;
    thumbAfter?: Record<string, number>;
} = {}) {
    let t = 0;
    const checks: string[] = [];
    const failOnce = new Set(extra.failFirst ?? []);
    let stopped = false;
    let rateLimited = false;
    const checker = createVideoChecker({
        now: () => t,
        wait: async (ms) => { t += ms; await Promise.resolve(); },
        stopReason: () => {
            if (extra.stopAt !== undefined && t >= extra.stopAt) stopped = true;
            return stopped ? 'stopped' : rateLimited ? 'rate-limited' : null;
        },
        check: async (id): Promise<VideoCheck> => {
            checks.push(id);
            await Promise.resolve();
            if (failOnce.delete(id)) return { status: 'failed', data: { error: 'network' } };
            if (extra.rateLimitAt !== undefined && t >= extra.rateLimitAt) {
                rateLimited = true;
                return { status: 'failed', data: { errorCode: 17 }, rateLimited: true };
            }
            const at = readyAt[id];
            if (at === 'error') return { status: 'error' };
            if (at === 'never' || t < at) return { status: 'processing' };
            const thumbAt = extra.thumbAfter?.[id] ?? 0;
            return { status: 'ready', thumbnailUrl: t >= thumbAt ? `https://scontent.xx.fbcdn.net/${id}.jpg` : null };
        },
    });
    return { checker, checks, time: () => t };
}

// Ten videos that Meta finishes together after 90 s: about one check per
// tick, then one per video. The old per-video loops made about 100.
{
    const ids = Array.from({ length: 10 }, (_, i) => `v${i}`);
    const { checker, checks, time } = harness(Object.fromEntries(ids.map(id => [id, 90_000])));
    const results = await Promise.all(ids.map(id => checker.ready(id)));
    assert.ok(results.every(r => r.ok && r.thumbnailUrl), 'all ready with thumbnails');
    assert.ok(checks.length <= 20, `10 videos at 90 s took ${checks.length} checks`);
    assert.ok(time() <= 100_000, `found ready by ${time()} ms`);
}

// The same video asked for twice shares one wait
{
    const { checker, checks } = harness({ a: 20_000 });
    const [one, two] = await Promise.all([checker.ready('a'), checker.ready('a')]);
    assert.equal(one, two);
    assert.equal(checks.filter(id => id === 'a').length, 3); // 0, 10 s, 20 s
    assert.equal(await checker.ready('a'), one, 'a later ad gets the same answer without a check');
    assert.equal(checks.length, 3);
}

// A stuck video doesn't hold up the others, and times out at the limit
{
    const { checker, time } = harness({ stuck: 'never', quick: 30_000 });
    const stuck = checker.ready('stuck');
    const quick = await checker.ready('quick');
    assert.ok(quick.ok);
    assert.ok(time() <= 50_000, `quick video found at ${time()} ms`);
    const late = await stuck;
    assert.ok(!late.ok && late.timedOut, 'stuck video times out');
    assert.ok(time() >= 12 * 60_000 && time() <= 12 * 60_000 + 20_000);
}

// A video Meta failed to process is final; the others carry on
{
    const { checker } = harness({ bad: 'error', good: 10_000 });
    const [bad, good] = await Promise.all([checker.ready('bad'), checker.ready('good')]);
    assert.ok(!bad.ok && bad.permanent);
    assert.ok(good.ok);
}

// A rate limit answers every waiting video at once and stops checking
{
    const { checker, checks } = harness({ a: 'never', b: 'never', c: 'never' }, { rateLimitAt: 20_000 });
    const results = await Promise.all(['a', 'b', 'c'].map(id => checker.ready(id)));
    assert.ok(results.every(r => !r.ok && !r.permanent));
    const count = checks.length;
    await checker.ready('d');
    assert.equal(checks.length, count, 'no checks after a rate limit');
}

// Stop answers every waiting video as stopped
{
    const { checker, checks } = harness({ a: 'never', b: 'never' }, { stopAt: 30_000 });
    const results = await Promise.all([checker.ready('a'), checker.ready('b')]);
    assert.ok(results.every(r => !r.ok && r.stopped));
    assert.ok(checks.length <= 4, `checks before stop: ${checks.length}`);
}

// Ready before its thumbnail: keep checking until the thumbnail is there
{
    const { checker } = harness({ a: 10_000 }, { thumbAfter: { a: 30_000 } });
    const r = await checker.ready('a');
    assert.ok(r.ok && r.thumbnailUrl);
}

// A check that failed for a passing reason fails that ad, but a later ad may try again
{
    const { checker } = harness({ a: 0 }, { failFirst: ['a'] });
    const first = await checker.ready('a');
    assert.ok(!first.ok && !first.permanent);
    await Promise.resolve();
    const second = await checker.ready('a');
    assert.ok(second.ok, 'retried');
}

// A video added after the checker went idle starts it again
{
    const { checker } = harness({ a: 0, b: 10_000 });
    assert.ok((await checker.ready('a')).ok);
    assert.ok((await checker.ready('b')).ok);
}

// Usage headers: the tier, the highest percentage and the time to regain access
{
    const headers = new Headers({
        'x-ad-account-usage': JSON.stringify({ acc_id_util_pct: 83.5, reset_time_duration: 120, ads_api_access_tier: 'development_access' }),
        'x-business-use-case-usage': JSON.stringify({ '123': [{ type: 'ads_management', call_count: 40, total_cputime: 5, total_time: 9, estimated_time_to_regain_access: 4 }] }),
        'x-app-usage': JSON.stringify({ call_count: 2, total_cputime: 1, total_time: 1 }),
    });
    const usage = readMetaUsage(headers);
    assert.ok(usage);
    assert.equal(usage.maxPct, 83.5);
    assert.equal(usage.tier, 'development_access');
    assert.equal(usage.regainMinutes, 4);
    assert.equal(usage.resetSeconds, 120);
    assert.equal(readMetaUsage(new Headers()), null);
    assert.equal(readMetaUsage(new Headers({ 'x-ad-account-usage': 'not json' })), null);
    const bucOnly = readMetaUsage(new Headers({ 'x-business-use-case-usage': JSON.stringify({ '9': [{ call_count: 100, ads_api_access_tier: 'standard_access' }] }) }));
    assert.equal(bucOnly?.maxPct, 100);
    assert.equal(bucOnly?.tier, 'standard_access');
}

// ── Pacer ────────────────────────────────────────────────────────────────
// Fake timers: wait(ms) resolves when the test advances the clock past it.
function clock() {
    let t = 0;
    let timers: Array<{ at: number; resolve: () => void }> = [];
    const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
    return {
        now: () => t,
        wait: (ms: number) => new Promise<void>(resolve => { timers.push({ at: t + ms, resolve }); }),
        async advance(ms: number) {
            const end = t + ms;
            for (;;) {
                await flush();
                const due = timers.filter(x => x.at <= end).sort((a, b) => a.at - b.at)[0];
                if (!due) break;
                t = due.at;
                timers = timers.filter(x => x !== due);
                due.resolve();
            }
            t = end;
            await flush();
        },
        flush,
    };
}
const usageResponse = (pct: number, tier = 'development_access') =>
    new Response('{}', { headers: { 'x-meta-usage': JSON.stringify({ pct, tier }) } });

// Low usage: calls run side by side, up to about half the cap in flight
{
    const c = clock();
    const pacer = createMetaPacer({ now: c.now, wait: c.wait, stopped: () => false, stoppedBody: () => ({}) });
    let started = 0;
    const releases: Array<() => void> = [];
    const calls = Array.from({ length: 20 }, () => pacer.run(3, () => {
        started++;
        return new Promise<Response>(resolve => releases.push(() => resolve(usageResponse(5))));
    }));
    await c.flush();
    assert.ok(started >= 5 && started <= 11, `uploads started at once from 0%: ${started}`);
    // Each answer frees the next one
    while (releases.length) { releases.shift()!(); await c.flush(); }
    await Promise.all(calls);
    assert.equal(started, 20);
}

// Past 50%: one call at a time, so each answer updates the reading first
{
    const c = clock();
    const pacer = createMetaPacer({ now: c.now, wait: c.wait, stopped: () => false, stoppedBody: () => ({}) });
    pacer.note({ pct: 55, tier: 'development_access' });
    let running = 0, most = 0;
    const releases: Array<() => void> = [];
    const calls = Array.from({ length: 4 }, () => pacer.run(1, () => {
        running++; most = Math.max(most, running);
        return new Promise<Response>(resolve => releases.push(() => { running--; resolve(usageResponse(56)); }));
    }));
    await c.flush();
    assert.equal(most, 1);
    while (releases.length) { releases.shift()!(); await c.flush(); }
    await Promise.all(calls);
    assert.equal(most, 1);
}

// Past 75%: wait for Meta's score to drain, and say so
{
    const c = clock();
    const pacing: Array<number | null> = [];
    const pacer = createMetaPacer({ now: c.now, wait: c.wait, stopped: () => false, onPacing: p => pacing.push(p), stoppedBody: () => ({}) });
    pacer.note({ pct: 90, tier: 'development_access' });
    let ran = false;
    const call = pacer.run(3, async () => { ran = true; return usageResponse(70); });
    await c.advance(10_000);
    assert.equal(ran, false, 'still waiting after 10 s');
    assert.equal(pacing[0], 90);
    await c.advance(120_000);
    await call;
    assert.ok(ran, 'ran once the score drained');
    assert.ok(c.now() <= 130_000);
    // 90% drained to under 75% minus the call's 5%: 300 s × (1 − 70/90) ≈ 67 s
    assert.equal(pacing.at(-1), null, 'pacing cleared');
    assert.ok(pacer.estimate() < PACE_PCT);
}

// Stopped while waiting: the call never runs and answers with the stop body
{
    const c = clock();
    let stop = false;
    const pacer = createMetaPacer({ now: c.now, wait: c.wait, stopped: () => stop, stoppedBody: () => ({ error: 'Stopped' }) });
    pacer.note({ pct: 95, tier: 'development_access' });
    let ran = false;
    const call = pacer.run(3, async () => { ran = true; return new Response('{}'); });
    await c.advance(5_000);
    stop = true;
    await c.advance(30_000);
    const res = await call;
    assert.equal(ran, false);
    assert.equal(res.status, 499);
    assert.deepEqual(await res.json(), { error: 'Stopped' });
}

// Standard tier: the same calls barely register
{
    const c = clock();
    const pacer = createMetaPacer({ now: c.now, wait: c.wait, stopped: () => false, stoppedBody: () => ({}) });
    pacer.note({ pct: 1, tier: 'standard_access' });
    let started = 0;
    const releases: Array<() => void> = [];
    Array.from({ length: 30 }, () => pacer.run(3, () => { started++; return new Promise<Response>(r => releases.push(() => r(usageResponse(1, 'standard_access')))); }));
    await c.flush();
    assert.equal(started, 30);
    releases.forEach(r => r());
}

assert.deepEqual(parseUsageHeader('{"pct":42.5,"tier":"development_access","regainMinutes":3}'), { pct: 42.5, tier: 'development_access', regainMinutes: 3 });
assert.equal(parseUsageHeader(null), null);
assert.equal(parseUsageHeader('{"tier":"x"}'), null);
assert.equal(META_CALL_POINTS.videoCheck, 1);
assert.equal(META_CALL_POINTS.videoUpload, 6);

// Cross-batch pacer seeding: a new batch remembers recent usage and drains it over elapsed time
{
    const c = clock();
    rememberMetaUsage({ pct: 80, tier: 'development_access' }, c.now());
    const seeded = getRememberedMetaUsage();
    assert.ok(seeded && seeded.reading.pct === 80);
    await c.advance(60_000); // 1 min of 5 min window drained -> 80 * 0.8 = 64%
    const pacer = createMetaPacer({
        now: c.now,
        wait: c.wait,
        stopped: () => false,
        stoppedBody: () => ({}),
        initialUsage: seeded,
    });
    assert.ok(Math.abs(pacer.estimate() - 64) < 0.01, `expected ~64% after 60s drain, got ${pacer.estimate()}`);
    const parsed = noteUsageFromResponse(usageResponse(42.5), c.now());
    assert.equal(parsed?.pct, 42.5);
    assert.equal(getRememberedMetaUsage()?.reading.pct, 42.5);
}

console.log('meta calls: all checks passed');
