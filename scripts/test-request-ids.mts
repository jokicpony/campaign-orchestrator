/**
 * Offline checks for the id guards the API routes apply before putting a
 * browser-sent id into a Graph or Drive URL path. No network.
 * Run: node --experimental-strip-types --no-warnings scripts/test-request-ids.mts
 */
import assert from 'node:assert/strict';
import { isDriveFileId, isMetaId, pickMetaThumbnails } from '../src/lib/server/ids.ts';
import { makeOAuthState, OAUTH_STATE_MAX_AGE_MS, readOAuthState } from '../src/lib/server/oauthState.ts';

for (const ok of ['act_1234567890', '120210000000000000', '1']) assert.equal(isMetaId(ok), true, ok);
for (const bad of ['', 'act_', 'act_12/ads', '123?fields=x', '123&access_token=x', 'me', '../me', 'act_12#', 123, null, undefined, ['1']]) {
    assert.equal(isMetaId(bad), false, String(bad));
}

for (const ok of ['1A2b3C4d5E6f7G8h9I0jKlMnOpQrStUvW', 'abc_DEF-123']) assert.equal(isDriveFileId(ok), true, ok);
for (const bad of ['', 'abc/def', 'abc?alt=media', '../files', 'abc def', 'a'.repeat(201), 42, null]) {
    assert.equal(isDriveFileId(bad), false, String(bad));
}

// Video thumbnails sent back by the wizard: only Meta's CDN, only for video ids
{
    const picked = pickMetaThumbnails({
        '120200000000001': 'https://scontent-den2-1.xx.fbcdn.net/v/t15/thumb.jpg?_nc_cat=1',
        '120200000000002': 'https://evil.example.com/fbcdn.net.jpg',
        '120200000000003': 'http://scontent.xx.fbcdn.net/plain-http.jpg',
        '120200000000004': 'https://fbcdn.net.evil.com/x.jpg',
        '120200000000005': 'https://user:pw@scontent.xx.fbcdn.net/x.jpg',
        'act_120200000000006': 'https://scontent.xx.fbcdn.net/x.jpg',
        '123/../me': 'https://scontent.xx.fbcdn.net/x.jpg',
        '120200000000007': 42,
        '120200000000008': 'not a url',
    });
    assert.deepEqual([...picked.keys()], ['120200000000001']);
    for (const bad of [null, undefined, 'x', ['https://scontent.xx.fbcdn.net/x.jpg'], 7]) assert.equal(pickMetaThumbnails(bad).size, 0);
}

// Meta OAuth state: the uid round-trips; forged, swapped, re-signed or stale states don't.
const secret = 'test-secret';
const state = makeOAuthState('uid-abc123', secret, 1_000_000);
assert.equal(readOAuthState(state, secret, 1_000_000 + 5000), 'uid-abc123');
assert.equal(readOAuthState(state, 'other-secret', 1_000_000), null);
assert.equal(readOAuthState(state, secret, 1_000_000 + OAUTH_STATE_MAX_AGE_MS + 1), null);
assert.equal(readOAuthState(state, secret, 1_000_000 - 1), null);
const [nonce, , issued, mac] = state.split('.');
assert.equal(readOAuthState([nonce, Buffer.from('victim').toString('base64url'), issued, mac].join('.'), secret, 1_000_000), null);
for (const bad of ['', 'abc', 'a.b.c', 'a.b.c.d.e', `${nonce}.${issued}.${mac}`]) assert.equal(readOAuthState(bad, secret, 1_000_000), null, bad);

console.log('request ids: all checks passed');
