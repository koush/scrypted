// Run with: npx tsx --test test/initial-rtcp.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shouldWaitForVideoRtcp } from '../src/types/camera/initial-rtcp';

const viewer = '192.0.2.10';

function wait({ target = viewer, peer = viewer, authenticated = true, session = 'one',
    addresses = [viewer], slow = false, remote = false, watch = false, knownHub = false } = {}) {
    const activeConnection = { remoteAddress: peer, isAuthenticated: () => authenticated };
    const controller = { streamManagements: [{ sessionIdentifier: session, activeConnection }] };
    return shouldWaitForVideoRtcp({ sessionID: 'one', targetAddress: target }, controller as any,
        addresses, { forceSlowConnection: slow, isLowBandwidth: remote, isWatch: watch, hasHomeHub: knownHub });
}

test('an opted-in direct viewer can start video before its first receiver report', () => {
    assert.equal(wait(), false);
    assert.equal(wait({ peer: '::ffff:' + viewer }), false);
});

test('the configured destination must match the authenticated peer of this session', () => {
    assert.equal(wait({ addresses: [] }), true);
    assert.equal(wait({ addresses: [viewer + '1'] }), true);
    assert.equal(wait({ session: 'two' }), true);
    assert.equal(wait({ peer: '192.0.2.11' }), true);
    assert.equal(wait({ authenticated: false }), true);
});

test('slow mode, remote streams and watches retain their normal startup policy', () => {
    assert.equal(wait({ slow: true }), true);
    assert.equal(wait({ remote: true }), true);
    assert.equal(wait({ watch: true }), true);
    assert.equal(wait({ knownHub: true, addresses: [] }), false);
    assert.equal(wait({ knownHub: true, slow: true }), true);
});
