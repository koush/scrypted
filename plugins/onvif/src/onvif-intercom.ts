import { createBindZero } from "@scrypted/common/src/listen-cluster";
import { RtspClient, parseSemicolonDelimited } from "@scrypted/common/src/rtsp-server";
import { parseSdp } from "@scrypted/common/src/sdp-utils";
import sdk, { FFmpegInput, Intercom, MediaObject, ScryptedMimeTypes } from "@scrypted/sdk";
import crypto from 'crypto';
import { RtpPacket } from '../../../packages/rtp/src/index';
import { nextSequenceNumber } from "../../homekit/src/types/camera/jitter-buffer";
import { RtspSmartCamera } from "../../rtsp/src/rtsp";
import { startRtpForwarderProcess } from '../../webrtc/src/rtp-forwarders';

const { mediaManager } = sdk;

const Require = 'www.onvif.org/ver20/backchannel';

export class OnvifIntercom implements Intercom {
    intercomClient: RtspClient;
    url: string;

    constructor(public camera: RtspSmartCamera) {
    }

    async checkIntercom() {
        const intercomClient = this.intercomClient = new RtspClient(this.camera.addRtspCredentials(this.url));
        intercomClient.console = this.camera.console;
        await intercomClient.options();

        const describe = await intercomClient.describe({
            Require,
        });
        this.camera.console.log('ONVIF Backchannel SDP:');
        this.camera.console.log(describe.body?.toString());
        const parsedSdp = parseSdp(describe.body.toString());
        const audioBackchannel = parsedSdp.msections.find(msection => msection.type === 'audio' && msection.direction === 'sendonly');
        if (!audioBackchannel)
            throw new Error('ONVIF audio backchannel not found');

        return { audioBackchannel, intercomClient };
    }

    async startIntercom(media: MediaObject) {
        const ffmpegInput = await mediaManager.convertMediaObjectToJSON<FFmpegInput>(media, ScryptedMimeTypes.FFmpegInput);

        await this.stopIntercom();

        const { audioBackchannel, intercomClient } = await this.checkIntercom();
        if (!audioBackchannel)
            throw new Error('ONVIF audio backchannel not found');

        const rtpServer = await createBindZero('udp4');
        const rtp = rtpServer.port;
        const rtcp = rtp + 1;

        let ip: string;
        let serverRtp: number;
        let transportDict: ReturnType<typeof parseSemicolonDelimited>;
        let tcp = false;
        let sessionHeader: string;
        try {
            const headers: any = {
                Require,
                Transport: `RTP/AVP;unicast;client_port=${rtp}-${rtcp}`,
            };

            const response = await intercomClient.request('SETUP', headers, audioBackchannel.control);
            transportDict = parseSemicolonDelimited(response.headers.transport);
            intercomClient.session = response.headers.session.split(';')[0];
            sessionHeader = response.headers.session;
            ip = new URL(this.url).hostname;

            const { server_port } = transportDict;
            const serverPorts = server_port.split('-');
            serverRtp = parseInt(serverPorts[0]);
        }
        catch (e) {
            tcp = true;
            this.camera.console.error('onvif udp backchannel failed, falling back to tcp', e);

            const headers: any = {
                Require,
                Transport: `RTP/AVP/TCP;unicast;interleaved=0-1`,
            };

            const response = await intercomClient.request('SETUP', headers, audioBackchannel.control);
            transportDict = parseSemicolonDelimited(response.headers.transport);
            intercomClient.session = response.headers.session.split(';')[0];
            sessionHeader = response.headers.session;
            ip = '127.0.0.1';
            const server = await createBindZero('udp4');
            intercomClient.client.on('close', () => server.server.close());
            serverRtp = server.port;
            server.server.on('message', data => {
                intercomClient.send(data, 0);
            });
        }
        this.camera.console.log('backchannel transport', transportDict);

        // some cameras (ie, Mobotix) advertise the backchannel with a static payload type only
        // ("m=audio 0 RTP/AVP 0") and no a=rtpmap line. fall back to the rtpmap derived from the m-line.
        const backchannelRtpmaps = audioBackchannel.rtpmaps.length ? audioBackchannel.rtpmaps : [audioBackchannel.rtpmap];
        const availableMatches = backchannelRtpmaps.filter(rtpmap => rtpmap.ffmpegEncoder);
        const defaultMatch = backchannelRtpmaps.find(rtpmap => rtpmap.ffmpegEncoder === 'pcm_mulaw') || backchannelRtpmaps.find(rtpmap => rtpmap.ffmpegEncoder);

        if (!defaultMatch)
            throw new Error('no supported codec was found for back channel');

        let ssrcBuffer: Buffer;
        if (transportDict.ssrc) {
            ssrcBuffer = Buffer.from(transportDict.ssrc, 'hex');
        }
        else {
            ssrcBuffer = crypto.randomBytes(4);
        }
        // this is set on every packet below rather than passed to ffmpeg: depending on
        // the version, ffmpeg only accepts the ssrc as a signed or as an unsigned int32.
        const ssrc = ssrcBuffer.readUint32BE(0);

        let { payloadType } = defaultMatch;

        await intercomClient.play({
            Require,
        });

        // the backchannel connection is send only and never runs the RtspClient read loop,
        // so the RTSP session must be kept alive explicitly. otherwise the camera expires
        // the session (30s on Reolink doorbells) and silently discards the talkback audio.
        // the RTSP default session timeout is 60s when the camera does not specify one.
        const sessionTimeout = parseInt(parseSemicolonDelimited(sessionHeader).timeout) || 60;
        const keepAlive = setInterval(() => {
            const write = intercomClient.hasGetParameter
                ? intercomClient.writeGetParameter()
                : intercomClient.writeOptions();
            write.catch(() => { });
        }, Math.max(sessionTimeout / 2, 1) * 1000);
        intercomClient.client.once('close', () => clearInterval(keepAlive));

        let pending: RtpPacket;
        let seqNumber = 0;

        const forwarder = await startRtpForwarderProcess(this.camera.console, ffmpegInput, {
            audio: {
                negotiate: async msection => {
                    const check = msection.rtpmap;
                    const channels = check.channels || 1;

                    return !!availableMatches.find(rtpmap => {
                        if (check.codec !== rtpmap.codec)
                            return false;
                        if (channels !== (rtpmap.channels || 1))
                            return false;
                        if (check.clock !== rtpmap.clock)
                            return false;
                        payloadType = check.payloadType;
                        // this default check should maybe be in sdp-utils.ts.
                        if (payloadType === undefined)
                            payloadType = 8;
                        return true;
                    });
                },
                onRtp: rtp => {
                    const p = RtpPacket.deSerialize(rtp);

                    if (!pending) {
                        pending = p;
                        return;
                    }

                    const clock = defaultMatch.clock || 8000;
                    const canAggregate = defaultMatch.ffmpegEncoder === 'pcm_mulaw' || defaultMatch.ffmpegEncoder === 'pcm_alaw';
                    const elapsedRtpTimeMs = Math.abs(pending.header.timestamp - p.header.timestamp) / clock * 1000;
                    if (canAggregate && elapsedRtpTimeMs <= 160 && pending.payload.length + p.payload.length <= 1024) {
                        pending.payload = Buffer.concat([pending.payload, p.payload]);
                        return;
                    }

                    pending.header.payloadType = payloadType;
                    pending.header.ssrc = ssrc;
                    pending.header.sequenceNumber = seqNumber;
                    seqNumber = nextSequenceNumber(seqNumber);
                    pending.header.marker = true;

                    if (!tcp)
                        rtpServer.server.send(pending.serialize(), serverRtp, ip);
                    else
                        intercomClient.send(pending.serialize(), 0);

                    pending = p;
                },
                codecCopy: 'ffmpeg',
                payloadType,
                packetSize: 1024,
                encoderArguments: [
                    '-acodec', defaultMatch.ffmpegEncoder,
                    '-ar', defaultMatch.clock.toString(),
                    "-b:a", "64k",
                    '-ac', defaultMatch.channels?.toString() || '1',
                    // ffmpeg packs several AAC frames per RTP packet by default; some devices
                    // (e.g. Amcrest AD110) only play the first, which makes talkback stutter.
                    ...(defaultMatch.codec === 'aac' ? ['-muxdelay', '0'] : []),
                ],
            }
        });

        intercomClient.client.on('close', () => forwarder.kill());
        forwarder.killPromise.finally(() => intercomClient.safeTeardown());

        this.camera.console.log('intercom playing');
    }

    async stopIntercom() {
        this.intercomClient?.safeTeardown();
        this.intercomClient = undefined;
    }
}