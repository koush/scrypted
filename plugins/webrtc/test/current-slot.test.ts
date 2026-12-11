// Run: node --experimental-strip-types --test plugins/webrtc/test/current-slot.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CurrentSlot } from '../src/current-slot.ts';

test('holds the value that was set', () => {
    const slot = new CurrentSlot<string>();
    assert.equal(slot.current, undefined);
    slot.set('a');
    assert.equal(slot.current, 'a');
});

test('releasing the current value clears it', () => {
    const slot = new CurrentSlot<string>();
    const release = slot.set('a');
    release();
    assert.equal(slot.current, undefined);
});

test('an old session closing does not clear the newer session (Ring talkback, 2026-12-11)', () => {
    // The rebroadcast starts a new WebRTC session before the old one has
    // finished closing. The old session's close must not wipe the new
    // session's intercom, or talkback fails with "not in call".
    const slot = new CurrentSlot<string>();
    const releaseOld = slot.set('old');
    slot.set('new');
    releaseOld();
    assert.equal(slot.current, 'new');
});

test('releasing twice is harmless', () => {
    const slot = new CurrentSlot<string>();
    const release = slot.set('a');
    release();
    slot.set('b');
    release();
    assert.equal(slot.current, 'b');
});
