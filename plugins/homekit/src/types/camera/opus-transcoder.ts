import { listenZeroSingleClient } from '@scrypted/common/src/listen-cluster';
import { RtspServer } from '@scrypted/common/src/rtsp-server';
import { addTrackControls, parseSdp } from '@scrypted/common/src/sdp-utils';
import { RtpPacket } from '@koush/werift-src/packages/rtp/src/rtp/rtp';
import { getOpusFrameDuration } from './opus-repacketizer';
import { startRtpForwarderProcess } from '../../../../webrtc/src/rtp-forwarders';

async function startOpusTranscoder(console: Console, encoderArguments: string[], packetSize: number, killPromise: Promise<unknown>, onRtp: (rtp: RtpPacket) => void) {
    const { url: tcpUrl, clientPromise, cancel } = await listenZeroSingleClient('127.0.0.1');
    killPromise.finally(cancel);
    const url = tcpUrl.replace('tcp:', 'rtsp:');
    const sdp = addTrackControls([
        'v=0', 'o=- 0 0 IN IP4 127.0.0.1', 's=Opus', 'c=IN IP4 127.0.0.1', 't=0 0',
        'm=audio 0 RTP/AVP 110', 'a=rtpmap:110 opus/48000/2', '',
    ].join('\r\n'));

    const serverPromise = clientPromise.then(async client => {
        killPromise.finally(() => client.destroy());
        client.on('error', () => { });
        const server = new RtspServer(client, sdp);
        await server.handlePlayback();
        // service keepalive and teardown requests from the rtsp client.
        server.handleSetup(['teardown']).catch(() => { });
        return server;
    });
    serverPromise.catch(() => { });

    const forwarder = await startRtpForwarderProcess(console, { url, container: 'rtsp', inputArguments: [] }, {
        audio: {
            codecCopy: 'transcode',
            encoderArguments,
            packetSize,
            onRtp: rtp => onRtp(RtpPacket.deSerialize(rtp)),
        },
    });
    killPromise.finally(() => forwarder.kill());
    const server = await serverPromise;
    const track = parseSdp(sdp).msections[0].control;

    return (rtp: RtpPacket) => {
        rtp.header.payloadType = 110;
        server.sendTrack(track, rtp.serialize(), false);
    };
}

// HomeKit only plays 20ms Opus frames, and sends mute or choppy audio for anything else.
// The frame duration is not reliably described by the SDP, so it is read from the packets.
// 20ms frames are passed through. If the source uses any other duration (Ring sends 60ms),
// the audio is transcoded.
export function createOpusFrameFilter(console: Console, encoderArguments: string[], packetSize: number, killPromise: Promise<unknown>, onRtp: (rtp: RtpPacket) => void) {
    let transcoder: Promise<void>;
    let transcode: (rtp: RtpPacket) => void;

    return (rtp: RtpPacket) => {
        // padding, no audio.
        if (!rtp.payload.length)
            return;

        if (!transcoder) {
            const duration = getOpusFrameDuration(rtp.payload);
            if (duration === 20) {
                onRtp(rtp);
                return;
            }
            console.log(`source audio is ${duration}ms Opus, HomeKit requires 20ms. transcoding audio.`);
            transcoder = startOpusTranscoder(console, encoderArguments, packetSize, killPromise, onRtp)
                .then(t => { transcode = t; }, e => console.error('audio transcoder failed', e));
        }

        // audio is dropped until the transcoder is ready.
        transcode?.(rtp);
    };
}
