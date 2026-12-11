// Run: node --experimental-strip-types --test plugins/webrtc/test/keyframe-audio-gate.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KeyframeAudioGate, containsH264Idr, createAudioGateForwarder, startKeyframeRequests } from '../src/keyframe-audio-gate.ts';

// H.264 RTP payloads (RFC 6184), as Ring sends them over WebRTC.
const SPS = Buffer.from([0x67, 0x64, 0x00, 0x29]);
const PPS = Buffer.from([0x68, 0xee, 0x3c, 0x80]);
const IDR_SINGLE = Buffer.from([0x65, 0x88, 0x84]);
const P_SLICE = Buffer.from([0x41, 0x9a, 0x02]);
const fuA = (type: number, start: boolean, end: boolean) =>
    Buffer.from([0x7c, (start ? 0x80 : 0) | (end ? 0x40 : 0) | type, 0x00, 0x01]);
const stapA = (...nalus: Buffer[]) => Buffer.concat([
    Buffer.from([0x78]),
    ...nalus.flatMap(n => [Buffer.from([n.length >> 8, n.length & 0xff]), n]),
]);

const IDR_TS = 1000;
const NEXT_TS = 5500;

test('containsH264Idr: finds IDR slices in every RTP packetization', () => {
    assert.equal(containsH264Idr(IDR_SINGLE), true);
    assert.equal(containsH264Idr(fuA(5, true, false)), true);
    assert.equal(containsH264Idr(fuA(5, false, false)), true);
    assert.equal(containsH264Idr(fuA(5, false, true)), true);
    assert.equal(containsH264Idr(stapA(SPS, PPS, IDR_SINGLE)), true);
});

test('containsH264Idr: parameter sets, P-frames and malformed input are not IDR', () => {
    assert.equal(containsH264Idr(SPS), false);
    assert.equal(containsH264Idr(PPS), false);
    assert.equal(containsH264Idr(P_SLICE), false);
    assert.equal(containsH264Idr(stapA(SPS, PPS)), false);
    assert.equal(containsH264Idr(fuA(1, true, false)), false);
    assert.equal(containsH264Idr(Buffer.alloc(0)), false);
    assert.equal(containsH264Idr(Buffer.from([0x7c])), false);
    // truncated STAP-A must not throw
    assert.equal(containsH264Idr(Buffer.from([0x78, 0x00, 0x09, 0x67])), false);
    // review #5: a zero-length STAP-A entry followed by a byte that looks like
    // an IDR header must not count as an IDR
    assert.equal(containsH264Idr(Buffer.from([0x78, 0x00, 0x00, 0x65, 0x00])), false);
});

test('gate opens at the END of the first keyframe (marker bit), not on its first fragments', () => {
    const gate = new KeyframeAudioGate();
    assert.equal(gate.onVideoPacket(SPS, IDR_TS, false), false);
    assert.equal(gate.onVideoPacket(PPS, IDR_TS, false), false);
    assert.equal(gate.onVideoPacket(fuA(5, true, false), IDR_TS, false), false);
    // review #4: a multi-slice keyframe: the end of the first slice is not the end of the frame
    assert.equal(gate.onVideoPacket(fuA(5, false, true), IDR_TS, false), false);
    assert.equal(gate.onVideoPacket(fuA(5, true, false), IDR_TS, false), false);
    assert.equal(gate.isOpen, false);
    assert.equal(gate.onVideoPacket(fuA(5, false, true), IDR_TS, true), true, 'marker on the keyframe opens it');
    assert.equal(gate.isOpen, true);
    assert.equal(gate.onVideoPacket(P_SLICE, NEXT_TS, true), false, 'reports opening only once');
});

test('gate opens when the next frame starts, for senders that never set the marker bit', () => {
    const gate = new KeyframeAudioGate();
    gate.onVideoPacket(IDR_SINGLE, IDR_TS, false);
    assert.equal(gate.isOpen, false);
    assert.equal(gate.onVideoPacket(P_SLICE, NEXT_TS, false), true);
});

test('a marker on a non-keyframe does not open the gate', () => {
    const gate = new KeyframeAudioGate();
    gate.onVideoPacket(P_SLICE, IDR_TS, true);
    gate.onVideoPacket(P_SLICE, NEXT_TS, true);
    assert.equal(gate.isOpen, false);
});

test('opens after the timeout if no keyframe ever arrives, so audio is never stuck off', () => {
    let now = 1000;
    const gate = new KeyframeAudioGate({ timeoutMs: 3000, now: () => now });
    assert.equal(gate.allowAudio(), false);   // timer starts at the first packet
    now = 3999;
    gate.onVideoPacket(P_SLICE, IDR_TS, true);
    assert.equal(gate.allowAudio(), false);
    now = 4000;
    assert.equal(gate.allowAudio(), true);
    assert.equal(gate.allowAudio(), true);
});

test('timer starts at the first media packet, not when the gate is created', () => {
    let now = 0;
    const gate = new KeyframeAudioGate({ timeoutMs: 3000, now: () => now });
    now = 6000; // ICE/DTLS set-up takes ~6 s before media flows
    assert.equal(gate.allowAudio(), false);
});

test('a video packet also starts the timer', () => {
    let now = 0;
    const gate = new KeyframeAudioGate({ timeoutMs: 3000, now: () => now });
    gate.onVideoPacket(SPS, IDR_TS, false);
    now = 3000;
    assert.equal(gate.allowAudio(), true);
});

// review #6: test the wiring the bridge actually uses, not just the gate class.
function makeForwarder() {
    const sent: string[] = [];
    const logs: string[] = [];
    const fwd = createAudioGateForwarder({
        sendAudio: b => sent.push('a:' + b.toString()),
        sendVideo: b => sent.push('v:' + b.toString()),
        log: (...args: any[]) => logs.push(args.join(' ')),
    });
    const video = (payload: Buffer, timestamp: number, marker: boolean, tag: string) =>
        fwd.video({ payload, timestamp, marker, serialize: () => Buffer.from(tag) });
    const audio = (tag: string) =>
        fwd.audio({ serialize: () => Buffer.from(tag) });
    return { sent, logs, video, audio };
}

test('forwarder: Ring start-up backlog is dropped, video always flows, audio flows after the keyframe', () => {
    const f = makeForwarder();
    for (let i = 0; i < 50; i++) f.audio('old');
    f.video(SPS, IDR_TS, false, 'sps');
    for (let i = 0; i < 40; i++) f.audio('old');
    f.video(PPS, IDR_TS, false, 'pps');
    f.video(fuA(5, true, false), IDR_TS, false, 'idr1');
    for (let i = 0; i < 7; i++) f.audio('old');   // backlog still arriving mid-IDR
    f.video(fuA(5, false, true), IDR_TS, true, 'idr2');
    f.audio('new');
    f.video(P_SLICE, NEXT_TS, true, 'p');
    assert.deepEqual(f.sent, ['v:sps', 'v:pps', 'v:idr1', 'v:idr2', 'a:new', 'v:p']);
    assert.equal(f.logs.length, 1);
    assert.match(f.logs[0], /dropped audio packets: 97/);
});

test('forwarder: each session gets its own gate', () => {
    const first = makeForwarder();
    first.video(IDR_SINGLE, IDR_TS, true, 'idr');
    first.audio('a1');
    const second = makeForwarder();
    second.audio('old');
    assert.deepEqual(first.sent, ['v:idr', 'a:a1']);
    assert.deepEqual(second.sent, [], 'a new session starts closed even after another session opened');
});

test('keyframe requests: one is sent immediately, then on the interval, until stopped', () => {
    // review #3: the first request used to wait for the first interval (4 s),
    // longer than the gate's 3 s fallback.
    let calls = 0;
    const timers: { fn: () => void, ms: number, cleared: boolean }[] = [];
    const stop = startKeyframeRequests(() => calls++, 4000, {
        setInterval: (fn: () => void, ms: number) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
        clearInterval: (t: any) => { t.cleared = true; },
    });
    assert.equal(calls, 1, 'requested immediately');
    assert.equal(timers.length, 1);
    assert.equal(timers[0].ms, 4000);
    timers[0].fn();
    assert.equal(calls, 2);
    stop();
    assert.equal(timers[0].cleared, true);
});

test('keyframe requests: an error sending one does not stop the schedule', () => {
    let calls = 0;
    const timers: { fn: () => void }[] = [];
    startKeyframeRequests(() => { calls++; throw new Error('transport closed'); }, 4000, {
        setInterval: (fn: () => void) => { const t = { fn }; timers.push(t); return t; },
        clearInterval: () => { },
    });
    assert.equal(calls, 1);
    timers[0].fn();
    assert.equal(calls, 2);
});
