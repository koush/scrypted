// Run with: node --experimental-transform-types --test test/camera-webrtc.test.ts
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import type { HomeKitRemoteStreamOptions, HomeKitRemoteVideoCamera, HomeKitRTCSignalingOptions } from '@scrypted/common/src/homekit-remote-stream';
import type { RTCSignalingChannel } from '@scrypted/sdk';
import { getVideoStreamSelection } from '../../webrtc/src/video-stream-selection.ts';

// The plugins bundle extensionless TypeScript imports. Let Node resolve
// those same source modules when running the delegate tests directly.
registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier.startsWith('@scrypted/common/src/') || specifier === './deferred')
            return nextResolve(specifier + '.ts', context);
        return nextResolve(specifier, context);
    },
});
const { createHomeKitWebRTCDelegate } = await import('../src/types/camera/camera-webrtc.ts');

const tiers = [
    { width: 3840, height: 2160, frameRate: 30, peakBitrate: 5000 },
    { width: 1280, height: 720, frameRate: 30, peakBitrate: 800 },
    { width: 640, height: 360, frameRate: 30, peakBitrate: 190 },
];
const offer = [
    'v=0',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111',
    'a=rtpmap:111 opus/48000/2',
    'm=video 9 UDP/TLS/RTP/SAVPF 104',
    'a=mid:1',
    'a=rtpmap:104 H265/90000',
    'a=fmtp:104 profile-id=1',
    'a=rid:1 send pt=104;max-width=3840;max-height=2160;max-fps=30;max-br=5000000',
    '',
].join('\r\n');
const remote: HomeKitRemoteStreamOptions = {
    id: 'remote-live',
    destinations: ['remote'],
    video: { codec: 'h265', width: 848, height: 480, maxBitrate: 799500, fps: 20 },
};

function createCamera(getStreams: () => HomeKitRemoteStreamOptions[]) {
    let signalingOptions: HomeKitRTCSignalingOptions;
    const camera: RTCSignalingChannel & HomeKitRemoteVideoCamera = {
        async getVideoStreamOptions(options?: { probeDestination: 'remote' }) {
            assert.deepEqual(options, { probeDestination: 'remote' });
            return getStreams();
        },
        async startRTCSignalingSession(session) {
            signalingOptions = session.options;
            await session.setRemoteDescription({ type: 'offer', sdp: offer }, undefined);
            return {
                async setPlayback() { },
                async endSession() { },
                async getRefreshAt() { },
                async extendSession() { },
            };
        },
        getVideoStream() {
            throw new Error('Soliciting an offer must not open a playback stream');
        },
    };
    const quiet = { log() { }, warn() { } } as unknown as Console;
    return {
        delegate: createHomeKitWebRTCDelegate(camera, quiet, tiers),
        selection: (isLocalNetwork: boolean) => getVideoStreamSelection(signalingOptions, isLocalNetwork, false),
    };
}

test('the HKSV3 offer and the WebRTC request use the same remote live stream', async t => {
    let streams: HomeKitRemoteStreamOptions[] = [
        { id: 'main', destinations: ['local'], video: { codec: 'h265', width: 3840, height: 2160, maxBitrate: 5000000 } },
        { id: 'recording', destinations: ['remote-recorder'], video: { codec: 'h265', width: 1920, height: 1080, maxBitrate: 3000000 } },
        remote,
    ];
    const { delegate, selection } = createCamera(() => streams);
    t.after(() => delegate.stopAll());
    const result = await delegate.handleSolicitOffer({ sessionIdentifier: '1', options: { sframeEnabled: true } });
    assert.equal(result.sdpOffer, offer.replace(
        'max-width=3840;max-height=2160;max-fps=30;max-br=5000000',
        'max-width=848;max-height=480;max-fps=20;max-br=800000',
    ));
    streams = [{ ...remote, id: 'new-remote-live' }];
    assert.deepEqual(selection(false), { id: 'remote-live', destination: 'remote' });
    assert.deepEqual(selection(true), { id: 'remote-live', destination: 'remote' });
    await delegate.handleSolicitOffer({ sessionIdentifier: '2', options: { sframeEnabled: true } });
    assert.deepEqual(selection(false), { id: 'new-remote-live', destination: 'remote' });
});

test('an observed HEVC bitrate and the fallback frame rate can populate the offer', async t => {
    const { delegate } = createCamera(() => [{
        ...remote,
        video: { codec: 'h265', width: 848, height: 480, bitrate: 240000 },
        observedVideoPeakBitrate: 480000,
    }]);
    t.after(() => delegate.stopAll());
    const result = await delegate.handleSolicitOffer({ sessionIdentifier: '1', options: { sframeEnabled: true } });
    assert.match(result.sdpOffer, /max-width=848;max-height=480;max-fps=30;max-br=600000/);
});

test('the closest fitting HAP tier supplies the bitrate when the source only reports its dimensions', async t => {
    const { delegate } = createCamera(() => [{
        ...remote,
        video: { codec: 'h265', width: 848, height: 480 },
    }]);
    t.after(() => delegate.stopAll());
    const result = await delegate.handleSolicitOffer({ sessionIdentifier: '1', options: { sframeEnabled: true } });
    assert.match(result.sdpOffer, /max-width=848;max-height=480;max-fps=30;max-br=800000/);
});

test('missing or unsuitable remote metadata keeps the existing offer and request', async t => {
    for (const streams of [
        [],
        [{ ...remote, video: { ...remote.video, height: undefined } }],
        [{ ...remote, video: { ...remote.video, codec: 'h264' } }],
        [remote, { ...remote, id: 'another-remote' }],
    ]) {
        const { delegate, selection } = createCamera(() => streams);
        t.after(() => delegate.stopAll());
        const result = await delegate.handleSolicitOffer({ sessionIdentifier: '1', options: { sframeEnabled: true } });
        assert.equal(result.sdpOffer, offer);
        assert.deepEqual(selection(false), { destination: 'remote' });
        assert.deepEqual(selection(true), {});
    }
});

test('other WebRTC clients retain normal network and compatibility selection', () => {
    const client = { homeKitRemoteStreamId: 'ignored' };
    assert.deepEqual(getVideoStreamSelection(client, true, false), {});
    assert.deepEqual(getVideoStreamSelection(client, false, false), { destination: 'remote' });
    assert.deepEqual(getVideoStreamSelection(client, false, true), { destination: 'medium-resolution' });
});
