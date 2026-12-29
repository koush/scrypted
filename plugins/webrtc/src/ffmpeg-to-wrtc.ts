import { Deferred } from "@scrypted/common/src/deferred";
import { addVideoFilterArguments } from "@scrypted/common/src/ffmpeg-helpers";
import { connectRTCSignalingClients, legacyGetSignalingSessionOptions } from "@scrypted/common/src/rtc-signaling";
import { getSpsPps, getSpsPpsVps, MSection } from "@scrypted/common/src/sdp-utils";
import sdk, { FFmpegInput, FFmpegTranscodeStream, Intercom, MediaObject, MediaStreamDestination, MediaStreamFeedback, RequestMediaStream, RTCAVSignalingSetup, RTCConnectionManagement, RTCInputMediaObjectTrack, RTCOutputMediaObjectTrack, RTCSignalingOptions, RTCSignalingSession, ScryptedInterface, ScryptedMimeTypes } from "@scrypted/sdk";
import { H264Repacketizer } from "../../homekit/src/types/camera/h264-packetizer";
import { OpusRepacketizer } from "../../homekit/src/types/camera/opus-repacketizer";
import { H265Repacketizer } from "./h265-packetizer";
import { logConnectionState, waitClosed, waitConnected, waitIceConnected } from "./peerconnection-util";
import { RtpCodecCopy, RtpTrack, RtpTracks, startRtpForwarderProcess } from "./rtp-forwarders";
import { ScryptedSessionControl } from "./session-control";
import { getAudioCodec, getFFmpegRtpAudioOutputArguments, optionalVideoCodec, opusAudioCodecOnly, requiredAudioCodecs, requiredVideoCodec } from "./webrtc-required-codecs";
import { MediaStreamTrack, PeerConfig, RTCPeerConnection, RTCRtpCodecParameters, RTCRtpTransceiver, RtpPacket, defaultPeerConfig, useSdesRTPStreamId } from "./werift";
import { WeriftSignalingSession } from "./werift-signaling-session";
import { logIsLocalIceTransport } from "./werift-util";
import { SFrameAudioReceiver, SFrameStreamCryptor, SFrameSuite } from "./sframe";
import { SFrameRepacketizer, SFrameRtpPacketizer } from "./sframe-repacketizer";

// A forwarder can be recreated while its peer connection and RTP sender remain alive.
// Retain counters/sequences for that sender, without extending its lifetime.
const sframeSenders = new WeakMap<RTCRtpTransceiver['sender'], {
    key: string, kid: string, ssrc: number, suite: SFrameSuite, packetizer: SFrameRtpPacketizer,
}>();

function getSFramePacketizer(sender: RTCRtpTransceiver['sender'], sframe: RTCSignalingOptions['sframe'], suite: SFrameSuite) {
    if (!sframe?.sendKey)
        return;
    const { key, kid } = sframe.sendKey;
    let state = sframeSenders.get(sender);
    if (state && (state.key !== key || state.kid !== kid || state.ssrc !== sender.ssrc || state.suite !== suite))
        throw new Error('SFrame sender configuration changed on an existing RTP sender');
    if (!state) {
        // Use a 1200-byte RTP payload budget; RTP and SRTP overhead is additional.
        const packetizer = new SFrameRtpPacketizer(new SFrameStreamCryptor(sframe.sendKey, sender.ssrc, suite), 1200);
        state = { key, kid, ssrc: sender.ssrc, suite, packetizer };
        sframeSenders.set(sender, state);
    }
    return state.packetizer;
}

function getDebugModeH264EncoderArgs() {
    return [
        '-profile:v', 'baseline',
        // ultrafast seems to have the lowest latency but forces constrained baseline
        // so the prior argument is redundant. It actualy seems like decoding non-baseline
        // on mac, at least, causes inherent latency which can't be flushed from upstream.
        '-preset', 'ultrafast',
        '-g', '60',
        "-c:v", "libx264",
        "-bf", "0",
        // "-tune", "zerolatency",
    ];
}

const fullResolutionAllowList = [
    'Windows',
    'Macintosh',
    'iPhone',
    'iPad',
    'iOS',
];

export async function createTrackForwarder(options: {
    timeStart: number,
    isLocalNetwork: boolean, destinationId: string, ipv4: boolean, type: string,
    requestMediaStream: RequestMediaStream,
    videoTransceiver: RTCRtpTransceiver, audioTransceiver: RTCRtpTransceiver,
    maximumCompatibilityMode: boolean, clientOptions: RTCSignalingOptions,
    sframe?: RTCSignalingOptions['sframe'],
}) {
    const {
        timeStart,
        isLocalNetwork, destinationId, type,
        requestMediaStream,
        videoTransceiver, audioTransceiver,
        maximumCompatibilityMode,
        clientOptions,
        sframe,
    } = options;

    const { sessionSupportsH264High, transcodeWidth, isMediumResolution, width, height } = parseOptions(clientOptions);

    let transcodeBaseline = maximumCompatibilityMode;
    // const transcodeBaseline = !sessionSupportsH264High || maximumCompatibilityMode;
    const handlesHighResolution = !isMediumResolution && !transcodeBaseline;

    let requestDestination: MediaStreamDestination;
    if (transcodeBaseline) {
        requestDestination = 'medium-resolution';
    }
    else if (!isLocalNetwork) {
        requestDestination = 'remote';
    }

    const hasH265Support = !!videoTransceiver?.codecs.find(codec => codec.mimeType === 'video/H265');

    const mo = await requestMediaStream({
        video: {
            // prefer h264 if available
            // todo: change this to h265 primary after some time to allow plugins to update to new
            // alternateCodecs property.
            codec: 'h264',
            // allow h265 if supported
            alternateCodecs: hasH265Support ? ['h265', 'h264'] : undefined,
            width,
            height,
        },
        audio: {
            codec: 'opus',
            alternateCodecs: ['opus', 'pcm_mulaw', 'pcm_alaw'],
        },
        adaptive: handlesHighResolution
            ? {
                codecSwitch: true,
                pictureLoss: true,
            }
            : undefined,
        destination: requestDestination,
        destinationId,
        tool: !handlesHighResolution ? 'ffmpeg' : 'scrypted',
    });

    if (!mo)
        return;

    let hasMediaStreamFeedback = false;
    try {
        const mediaStreamFeedback = await sdk.connectRPCObject(await sdk.mediaManager.convertMediaObject<MediaStreamFeedback>(mo, ScryptedMimeTypes.MediaStreamFeedback));
        if (mediaStreamFeedback) {
            videoTransceiver.sender.onRtcp.subscribe(rtcp => {
                mediaStreamFeedback.onRtcp(rtcp.serialize());
            });
            hasMediaStreamFeedback = true;
        }
    }
    catch (e) {
    }

    const console = sdk.deviceManager.getMixinConsole(mo.sourceId);
    const ffmpegInput = await sdk.mediaManager.convertMediaObjectToJSON<FFmpegInput>(mo, ScryptedMimeTypes.FFmpegInput);
    const { mediaStreamOptions } = ffmpegInput;

    // this transcode fallback is for low power devices like the echo show that
    // will crap out if fed a high resolution stream.
    if (isMediumResolution && !transcodeBaseline) {
        // don't transcode on cheapo windows laptops with tiny screens
        // which are capable of handling high resolution streams.
        // this transcode fallback should only be used on Linux devices.
        // But it may not report itself as Linux, so do a non-Windows/Mac/iOS check.
        let found = false;
        for (const allow of fullResolutionAllowList) {
            found ||= options?.clientOptions?.userAgent?.includes(allow);
        }
        if (!found) {
            const width = ffmpegInput?.mediaStreamOptions?.video?.width;
            transcodeBaseline = !width || width > 1280;
        }
    }

    console.log('Client Stream Profile', {
        transcodeBaseline,
        sessionSupportsH264High,
        maximumCompatibilityMode,
        ...clientOptions,
        sframe: sframe ? { profile: sframe.profile, hasSendKey: !!sframe.sendKey } : undefined,
    });

    const findAndSetCodec = (transceiver: RTCRtpTransceiver, mimeType: string) => {
        const found = transceiver?.codecs.find(codec => codec.mimeType === mimeType);
        if (found)
            transceiver.sender.codec = found;
        return found;
    };

    const codecMap = {
        'audio/PCMU': 'pcm_mulaw',
        'audio/PCMA': 'pcm_alaw',
        'audio/opus': 'opus',
        'video/H264': 'h264',
        'video/H265': 'h265',
    };

    const codecReverseMap = {
        'pcm_mulaw': 'audio/PCMU',
        'pcm_alaw': 'audio/PCMA',
        'opus': 'audio/opus',
        'h264': 'video/H264',
        'h265': 'video/H265',
    }

    let willNeedTranscode = mediaStreamOptions?.video?.codec !== 'h264';
    if (!maximumCompatibilityMode) {
        if (mediaStreamOptions?.audio?.codec === 'pcm_mulaw') {
            findAndSetCodec(audioTransceiver, 'audio/PCMU');
        }
        else if (mediaStreamOptions?.audio?.codec === 'pcm_alaw') {
            findAndSetCodec(audioTransceiver, 'audio/PCMA');
        }

        if (mediaStreamOptions?.video?.codec === 'h265') {
            if (hasH265Support) {
                findAndSetCodec(videoTransceiver, 'video/H265');
                willNeedTranscode = false;
            }
        }
    }

    const { name: audioCodecName } = getAudioCodec(audioTransceiver.sender.codec);
    let audioCodecCopy = maximumCompatibilityMode ? undefined : audioCodecName;

    const videoTranscodeArguments: string[] = [];
    // A HomeKit package lens may have just one stream, larger than the
    // dimensions advertised in its WebRTC offer. Keep the negotiated HEVC codec.
    const homeKitScreen = hasH265Support && sframe?.profile === 'homekit' && clientOptions?.screen;
    const transcode = transcodeBaseline
        || !!homeKitScreen
        || willNeedTranscode;

    // let videoCodecCopy: RtpCodecCopy = transcode ? undefined : 'h264';
    const compatibleH264 = !mediaStreamOptions?.video?.h264Info?.reserved30 && !mediaStreamOptions?.video?.h264Info?.reserved31;
    let videoCodecCopy: RtpCodecCopy;
    if (!transcode && compatibleH264) {
        if (mediaStreamOptions?.video?.codec === 'h264')
            videoCodecCopy = 'h264';
        else if (mediaStreamOptions?.video?.codec === 'h265')
            videoCodecCopy = 'h265';
    }

    if (ffmpegInput.mediaStreamOptions?.oobCodecParameters)
        videoTranscodeArguments.push("-bsf:v", "dump_extra");

    if (transcode) {
        const conservativeDefaultBitrate = isLocalNetwork ? 1000000 : 500000;
        const bitrate = maximumCompatibilityMode ? conservativeDefaultBitrate : conservativeDefaultBitrate;
        videoTranscodeArguments.push(
            // this seems to cause issues with presets i think.
            // '-level:v', '4.0',
            "-b:v", bitrate.toString(),
            "-bufsize", (2 * bitrate).toString(),
            "-maxrate", bitrate.toString(),
            '-r', '15',
        );

        const scaleFilter = homeKitScreen
            ? `scale=${Math.trunc(homeKitScreen.width)}:${Math.trunc(homeKitScreen.height)}:flags=fast_bilinear,setsar=1,fps=15`
            : `scale='min(${transcodeWidth},iw)':-2`;
        addVideoFilterArguments(videoTranscodeArguments, scaleFilter);

        if (homeKitScreen) {
            findAndSetCodec(videoTransceiver, 'video/H265');
            videoTranscodeArguments.push('-c:v', 'libx265', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast', '-tune', 'zerolatency',
                '-g', '15', '-x265-params', 'pools=2:frame-threads=1:log-level=error');
        }
        else if (transcodeBaseline) {
            // baseline profile must use libx264, not sure other encoders properly support it.
            videoTranscodeArguments.push(

                ...getDebugModeH264EncoderArgs(),
            );

            // unable to find conditions to make this working properly.
            // encoding results in chop if bitrate is not sufficient.
            // this may need to be aligned with h264 level?
            // or no bitrate hint?
            // videoArgs.push('-tune', 'zerolatency');
        }
        else {
            videoTranscodeArguments.push(...getDebugModeH264EncoderArgs());
        }
    }
    else {
        videoTranscodeArguments.push('-vcodec', 'copy')
    }

    const audioTranscodeArguments = getFFmpegRtpAudioOutputArguments(ffmpegInput.mediaStreamOptions?.audio, audioTransceiver.sender.codec, maximumCompatibilityMode);

    let needPacketization = !!videoCodecCopy;
    if (transcode) {
        try {
            const transcodeStream: FFmpegTranscodeStream = await sdk.mediaManager.convertMediaObject(mo, ScryptedMimeTypes.FFmpegTranscodeStream);
            await transcodeStream({
                videoTranscodeArguments,
                audioTranscodeArguments,
            });
            videoTranscodeArguments.splice(0, videoTranscodeArguments.length);
            videoCodecCopy = 'copy';
            audioCodecCopy = 'copy';
            // is this really necessary?
            needPacketization = true;
        }
        catch (e) {
        }
    }

    if (hasMediaStreamFeedback)
        needPacketization = false;

    let opusRepacketizer: OpusRepacketizer;
    const audioSFrame = audioTransceiver && getSFramePacketizer(audioTransceiver.sender, sframe, 8);
    let lastPacketTs: number = 0;
    const audioRtpTrack: RtpTrack = {
        negotiate: async msection => {
            if (!audioCodecCopy)
                return false;
            if (audioCodecCopy === 'copy')
                return true;
            if (msection.codec === 'opus')
                return msection.rtpmap.clock === 48000;
            if (msection.codec !== 'pcm_mulaw' && msection.codec !== 'pcm_alaw')
                return false;
            // alexa doesn't support these though they're required by webrtc spec...
            if (msection.codec === 'pcm_mulaw' && !audioTransceiver.codecs.find(codec => codec.mimeType === 'audio/PCMU'))
                return false;
            if (msection.codec === 'pcm_alaw' && !audioTransceiver.codecs.find(codec => codec.mimeType === 'audio/PCMA'))
                return false;
            return msection.rtpmap.clock === 8000;
        },
        // codecCopy: audioCodecCopy,
        alternateCodecs: ['opus', 'pcm_mulaw', 'pcm_alaw'],
        onRtp: (buffer, codec) => {
            if (false && audioTransceiver.sender.codec.mimeType?.toLowerCase() === "audio/opus") {
                // this will use 3 20ms frames, 60ms. seems to work up to 6/120ms
                if (!opusRepacketizer)
                    opusRepacketizer = new OpusRepacketizer(3);
                for (const rtp of opusRepacketizer.repacketize(RtpPacket.deSerialize(buffer))) {
                    audioTransceiver.sender.sendRtp(rtp);
                }
            }
            else {
                if (codecMap[audioTransceiver.sender.codec.mimeType] !== codec)
                    findAndSetCodec(audioTransceiver, codecReverseMap[codec]);
                const rtp = RtpPacket.deSerialize(buffer);
                const now = Date.now();
                rtp.header.marker = now - lastPacketTs > 1000; // set the marker if it's been more than 1s since the last packet
                rtp.header.payloadType = audioTransceiver.sender.codec.payloadType;
                // pcm audio can be concatenated.
                // hikvision seems to send 40ms duration packets, so 25 packets per second.
                if (audioSFrame) {
                    for (const packet of audioSFrame.packetize(rtp, rtp.payload))
                        audioTransceiver.sender.sendRtp(packet);
                }
                else {
                    audioTransceiver.sender.sendRtp(rtp.serialize());
                }
                lastPacketTs = now;
            }
        },
        encoderArguments: [
            ...audioTranscodeArguments,
        ],
        firstPacket: rtp => {
            const packet = RtpPacket.deSerialize(rtp);
            audioTransceiver.sender.replaceRTP(packet.header, true);
        },
    };

    // ipv4 mtu is 1500
    // so max usable packet size is 1500 - tcp header - ip header
    // 1500 - 20 - 20 = 1460.
    // but set to 1440 just to be safe.
    // 1/9/2023: bug report from eweber discovered that usable MTU on tmobile is 1424.
    // additional consideration should be given whether to always enforce ipv6 mtu on
    // non-local destination?
    // const videoPacketSize = options.ipv4 ? 1424 : 1300;
    // 1/9/2023:
    // 1378 is what homekit requests, regardless of local or remote network.
    // so setting 1378 as the fixed value seems wise, given apple probably has
    // better knowledge of network capabilities, and also mirrors
    // from my cursory research into ipv6, the MTU is no lesser than ipv4, in fact
    // the min mtu is larger.
    // 2024/06/20: webrtc MTU is typically 1200 as seen in chrome:
    // https://groups.google.com/g/discuss-webrtc/c/gH5ysR3SoZI
    // https://bloggeek.me/webrtcglossary/mtu-size/
    // apparently this is due to guaranteeing reliability for weird networks.
    // most of these networks can be correctly configured with an increased MTU (wireguard, tailscale),
    // but others can not, like iCloud Private Relay.
    // iCloud Private Relay ends up coming through TURN, as do many other restrictive networks.
    // so when a turn (aka relay) server is used, a smaller MTU must be used. Otherwise optimistically use
    // the normal/larger default.
    // After a bit of fiddling with iCloud Private Relay, 1246 was arrived at as the optimal value.
    // 2024/06/28: Setting to 1200 due to FirstNet.
    // After further user testing, FirstNet MTU seems be around 1200, though advertised at 1342.
    // So using Chrome's 1200 seems best, though crappy.
    // https://iotdevices.att.com/att-iot/FirstNetMTU.aspx
    const videoPacketSize = 1200;
    let repacketizer: H264Repacketizer | H265Repacketizer | SFrameRepacketizer;
    let videoSection: MSection;

    const videoRtpTrack: RtpTrack = {
        codecCopy: videoCodecCopy,
        alternateCodecs: hasH265Support ? ['h264', 'h265'] : undefined,
        packetSize: videoPacketSize,
        onMSection: (v) => videoSection = v,
        onRtp: (buffer, codec) => {
            const senderParameters = videoTransceiver.sender.getParameters();
            let onRtp: typeof videoRtpTrack.onRtp;

            const videoSFrame = getSFramePacketizer(videoTransceiver.sender, sframe, 6);
            if ((needPacketization || videoSFrame) && !repacketizer) {
                const maxPayload = videoSFrame ? Infinity : videoPacketSize - 12;
                let depacketizer: H264Repacketizer | H265Repacketizer;
                if (codec === 'h264') {
                    const spsPps = videoSection && getSpsPps(videoSection);
                    // adjust packet size for the rtp packet header (12).
                    depacketizer = new H264Repacketizer(console, maxPayload, {
                        ...spsPps,
                    });
                }
                else if (codec === 'h265') {
                    const spsPpsVps = videoSection && getSpsPpsVps(videoSection);
                    // adjust packet size for the rtp packet header (12).
                    depacketizer = new H265Repacketizer(console, maxPayload, {
                        ...spsPpsVps,
                    });
                }

                if (!depacketizer)
                    throw new Error(`Unsupported video repacketizer codec: ${codec}`);
                repacketizer = videoSFrame ? new SFrameRepacketizer(depacketizer, videoSFrame) : depacketizer;

                onRtp = (buffer, codec) => {
                    if (codecMap[videoTransceiver.sender.codec.mimeType] !== codec)
                        findAndSetCodec(videoTransceiver, codecReverseMap[codec]);
                    const repacketized = repacketizer.repacketize(RtpPacket.deSerialize(buffer));
                    for (const packet of repacketized) {
                        videoTransceiver.sender.sendRtp(packet);
                    }
                };
            }
            else {
                onRtp = (buffer, codec) => {
                    if (codecMap[videoTransceiver.sender.codec.mimeType] !== codec)
                        findAndSetCodec(videoTransceiver, codecReverseMap[codec]);
                    videoTransceiver.sender.sendRtp(buffer);
                };
            }

            videoRtpTrack.onRtp = onRtp;
            videoRtpTrack.onRtp(buffer, codec);
        },
        encoderArguments: [
            ...videoTranscodeArguments,
        ],
        firstPacket: rtp => {
            console.log('first video packet', Date.now() - timeStart);
            const packet = RtpPacket.deSerialize(rtp);
            videoTransceiver.sender.replaceRTP(packet.header, true);
        },
    };

    let tracks: RtpTracks;
    if (ffmpegInput.mediaStreamOptions?.audio === null || !audioTransceiver) {
        tracks = {
            video: videoRtpTrack,
        }
    }
    else if (ffmpegInput.mediaStreamOptions?.video === null || !videoTransceiver) {
        tracks = {
            audio: audioRtpTrack,
        }
    }
    else {
        tracks = {
            video: videoRtpTrack,
            audio: audioRtpTrack,
        }
    }

    return startRtpForwarderProcess(console, ffmpegInput, tracks);
}

// https://en.wikipedia.org/wiki/Advanced_Video_Coding#Profiles
const highProfiles = [
    100,
    110,
    122,
    244,
];
const highProfilesHex = highProfiles.map(p => p.toString(16));

export function parseOptions(options: RTCSignalingOptions) {
    // should really inspect the session description here.
    // we assume that the camera doesn't output h264 baseline, because
    // that is awful quality. so check to see if the session has an
    // explicit list of supported codecs with a passable h264 high on it.
    let sessionSupportsH264High = !!options?.capabilities?.video?.codecs
        ?.filter(codec => codec.mimeType.toLowerCase() === 'video/h264')
        // 42 is baseline profile
        // 64001f (chrome) or 640c1f (safari) is high profile.
        // firefox only advertises 42e01f.
        // nest hub max offers high 640015. this means the level (hex 15) is 2.1,
        // this corresponds to a resolution of 480p according to the spec?
        // https://en.wikipedia.org/wiki/Advanced_Video_Coding#Levels
        // however, the 640x1f indicates a max resolution of 720p, but
        // desktop browsers can handle 1080p+ fine regardless, since it does
        // not actually seem to confirm the level. the level is merely a hint
        // to make a rough guess as to the decoding capability of the client.
        ?.find(codec => {
            let sdpFmtpLine = codec.sdpFmtpLine?.toLowerCase() || '';
            for (const hex of highProfilesHex) {
                if (sdpFmtpLine.includes(`profile-level-id=${hex}`))
                    return true;
            }
            return false;
        });


    // firefox is misleading. special case that to disable transcoding.
    if (options?.userAgent?.includes('Firefox/'))
        sessionSupportsH264High = true;

    // Some devices return a `screen width` value that is not a multiple of 2, which is not allowed for the h264 codec.
    // Convert to a smaller even value.
    const screenWidthForTranscodeH264 = !options?.screen?.width
        ? 960
        : Math.trunc(options?.screen?.width / 2) * 2;

    const transcodeWidth = Math.max(640, Math.min(screenWidthForTranscodeH264, 1280));
    const devicePixelRatio = options?.screen?.devicePixelRatio || 1;
    const width = (options?.screen?.width * devicePixelRatio) || undefined;
    const height = (options?.screen?.height * devicePixelRatio) || undefined;
    const max = Math.max(width, height);
    const isMediumResolution = !sessionSupportsH264High || (max && max < 1920);

    return {
        sessionSupportsH264High,
        transcodeWidth,
        isMediumResolution,
        width: isMediumResolution ? 1280 : width,
        height: isMediumResolution ? 720 : height,
    };
}

class WebRTCTrack implements RTCOutputMediaObjectTrack, RTCInputMediaObjectTrack {
    control: ScryptedSessionControl;
    removed = new Deferred<void>();

    constructor(public connectionManagement: WebRTCConnectionManagement, public video: RTCRtpTransceiver, public audio: RTCRtpTransceiver, intercom: Intercom) {
        this.control = new ScryptedSessionControl(this.connectionManagement, intercom,
            update => this.connectionManagement.updateSFrameReceiveKeys(update), connectionManagement.sframeAudioReceiver);
        this.connectionManagement.activeTracks.add(this);
    }

    async onStop(): Promise<void> {
        return this.removed.promise;
    }

    attachForwarder(f: Awaited<ReturnType<typeof createTrackForwarder>>) {
        const stopped = this.removed;
        f.killPromise.then(() => stopped.resolve(undefined)).catch(e => stopped.reject(e));
    }

    async replace(mediaObject: MediaObject): Promise<void> {
        const { createTrackForwarder, intercom } = await this.connectionManagement.createTracks(mediaObject);

        this.cleanup(true);

        this.removed = new Deferred();
        this.control = new ScryptedSessionControl(this.connectionManagement, intercom,
            update => this.connectionManagement.updateSFrameReceiveKeys(update), this.connectionManagement.sframeAudioReceiver);

        const f = await createTrackForwarder(this.video, this.audio);
        this.attachForwarder(f);
        this.removed.promise.finally(() => f.kill());
    }

    cleanup(cleanupTrackOnly: boolean) {
        if (this.removed.finished)
            return;
        this.removed.resolve(undefined);
        this.control.endSession();
        this.video.sender.onRtcp.allUnsubscribe();

        if (cleanupTrackOnly)
            return;

        this.connectionManagement.activeTracks.delete(this);
        this.video.stop();
        this.audio.stop();
        // the connection may close its tracks after the peer connection has been closed,
        // where removeTrack throws. the peer connection has already stopped the transceivers.
        if (!this.connectionManagement.closed) {
            this.connectionManagement.pc.removeTrack(this.video.sender);
            this.connectionManagement.pc.removeTrack(this.audio.sender);
        }
    }

    async stop(): Promise<void> {
        return this.cleanup(false);
    }

    setPlayback(options: { audio: boolean; video: boolean; }): Promise<MediaObject> {
        return this.control.setPlaybackInternal(options);
    }
}

export class WebRTCConnectionManagement implements RTCConnectionManagement {
    readonly sframe: RTCSignalingOptions['sframe'];
    readonly sframeReceiveKeys = new Map<string, string>();
    readonly sframeAudioReceiver = new SFrameAudioReceiver(this.sframeReceiveKeys);
    pc: RTCPeerConnection;
    private negotiationDeferred = new Deferred<void>();
    weriftSignalingSession: WeriftSignalingSession;
    activeTracks = new Set<WebRTCTrack>();
    closed = false;

    constructor(public console: Console, public clientSession: RTCSignalingSession,
        public requireOpus: boolean,
        public maximumCompatibilityMode: boolean,
        public clientOptions: RTCSignalingOptions,
        public options: {
            configuration: RTCConfiguration,
            weriftConfiguration: Partial<PeerConfig>,
        }) {

        this.sframe = clientOptions?.sframe ? {
            profile: clientOptions.sframe.profile,
            sendKey: clientOptions.sframe.sendKey ? { ...clientOptions.sframe.sendKey } : undefined,
        } : undefined;
        const weriftConfiguration = { ...options.weriftConfiguration };

        this.pc = new RTCPeerConnection({
            // werift supports ice servers, but it seems to fail for some reason.
            // it does not matter, as we can send the ice servers to the browser instead.
            // the cameras and alexa targets will also provide externally reachable addresses.
            codecs: {
                audio: [
                    ...(requireOpus ? opusAudioCodecOnly : requiredAudioCodecs),
                ],
                video: [
                    requiredVideoCodec,
                    optionalVideoCodec,
                ],
            },
            ...weriftConfiguration,
        });
        logConnectionState(console, this.pc);
        waitClosed(this.pc).catch(error => this.console.error('WebRTC close failed', error)).then(() => {
            this.closed = true;
            this.sframeReceiveKeys.clear();
            this.sframeAudioReceiver.clear();
            for (const track of this.activeTracks) {
                track.cleanup(false);
            }
            this.activeTracks.clear();
        });
        waitConnected(this.pc)
            .then(() => logIsLocalIceTransport(this.console, this.pc)).catch(() => { });

        this.weriftSignalingSession = new WeriftSignalingSession(console, this.pc);
    }

    async probe() {
    }

    async updateSFrameReceiveKeys(update: Parameters<NonNullable<ScryptedSessionControl['updateSFrameReceiveKeys']>>[0]) {
        if (this.closed)
            return;
        for (const kid of update.remove) {
            this.sframeReceiveKeys.delete(kid);
            this.sframeAudioReceiver.removeKey(kid);
        }
        for (const { kid, key } of update.add)
            this.sframeReceiveKeys.set(kid, key);
    }

    async createTracks(mediaObject: MediaObject) {
        let requestMediaStream: RequestMediaStream;

        try {
            requestMediaStream = await sdk.connectRPCObject(await sdk.mediaManager.convertMediaObject(mediaObject, ScryptedMimeTypes.RequestMediaStream));
        }
        catch (e) {
            mediaObject = await sdk.connectRPCObject(mediaObject);
            requestMediaStream = async () => mediaObject;
        }

        const wrapped: RequestMediaStream = async options => {
            if (!requestMediaStream)
                throw new Error("RequestMediaStream can't be called twice");
            const rms = requestMediaStream;
            requestMediaStream = undefined;
            const mo = rms(options);
            return sdk.connectRPCObject(mo);
        }

        let intercom = sdk.systemManager.getDeviceById<Intercom>(mediaObject.sourceId);
        if (!intercom.interfaces?.includes(ScryptedInterface.Intercom))
            intercom = undefined;

        const vtrack = new MediaStreamTrack({
            kind: "video",
        });

        const atrack = new MediaStreamTrack({ kind: "audio" });
        const console = sdk.deviceManager.getMixinConsole(mediaObject.sourceId);

        const timeStart = Date.now();

        return {
            vtrack,
            atrack,
            intercom,
            createTrackForwarder: async (videoTransceiver: RTCRtpTransceiver, audioTransceiver: RTCRtpTransceiver) => {
                const ret = await createTrackForwarder({
                    timeStart,
                    ...logIsLocalIceTransport(console, this.pc),
                    requestMediaStream: wrapped,
                    videoTransceiver,
                    audioTransceiver,
                    maximumCompatibilityMode: this.maximumCompatibilityMode,
                    clientOptions: this.clientOptions,
                    sframe: this.sframe,
                });
                return ret;
            },
        }
    }

    get negotiation() {
        if (this.negotiationDeferred.finished)
            this.negotiationDeferred = new Deferred();
        return this.negotiationDeferred.promise;
    }

    async negotiateRTCSignalingSession() {
        return this.negotiateRTCSignalingSessionInternal({
            configuration: this.options?.configuration,
        });
    }

    async negotiateRTCSignalingSessionInternal(clientSetup: Partial<RTCAVSignalingSetup>, clientOffer?: boolean): Promise<void> {
        try {
            if (clientOffer) {
                await connectRTCSignalingClients(this.console,
                    this.clientSession, clientSetup,
                    this.weriftSignalingSession, {});
            }
            else {
                await connectRTCSignalingClients(this.console,
                    this.weriftSignalingSession, {},
                    this.clientSession, clientSetup,
                );
            }
            this.negotiationDeferred.resolve(undefined);
        }
        catch (e) {
            this.console.error('negotiation failed', e);
            this.negotiationDeferred.reject(e);
            throw e;
        }
    }

    async addTrack(mediaObject: MediaObject, options?: {
        videoMid?: string,
        audioMid?: string,
        videoDirection?: 'sendrecv' | 'sendonly' | 'recvonly',
        audioDirection?: 'sendrecv' | 'sendonly' | 'recvonly',
    }) {
        const { atrack, vtrack, createTrackForwarder, intercom } = await this.createTracks(mediaObject);

        // no support for 2 way video yet.
        const videoDirection = 'sendonly';
        let audioDirection = options?.audioDirection || 'sendrecv';
        if (!intercom) {
            audioDirection = 'sendonly';
        }

        const videoTransceiver = this.pc.addTransceiver(vtrack, {
            direction: videoDirection,
        });

        if (options?.videoMid)
            videoTransceiver.mid = options.videoMid;

        const audioTransceiver = this.pc.addTransceiver(atrack, {
            direction: audioDirection,
        });
        if (options?.audioMid)
            audioTransceiver.mid = options.audioMid;

        const ret = new WebRTCTrack(this, videoTransceiver, audioTransceiver, intercom);

        this.negotiation.then(async () => {
            try {
                if (this.pc.remoteIsBundled) {
                    this.console.log('waiting connected');
                    await waitConnected(this.pc);
                    this.console.log('done waiting connected');
                }
                else {
                    this.console.log('waiting ice connected');
                    await waitIceConnected(this.pc);
                    this.console.log('done waiting ice connected');
                }
                if (ret.removed.finished)
                    return;
                const f = await createTrackForwarder(videoTransceiver, audioTransceiver);
                ret.attachForwarder(f);
                ret.removed.promise.finally(() => f?.kill());
            }
            catch (e) {
                this.console.error('Error starting playback for WebRTC track.', e);
                ret.cleanup(false);
            }
        });

        return ret;
    }

    async connectRPCObject(o: any) {
        // this should never actually be called as the client side should call the getParam version.
        return sdk.connectRPCObject(o);
    }

    async close(): Promise<void> {
        this.closed = true;
        this.sframeReceiveKeys.clear();
        this.sframeAudioReceiver.clear();
        for (const track of this.activeTracks) {
            track.cleanup(false);
        }
        this.activeTracks.clear();
        this.pc.close();
    }

    async waitClosed() {
        await waitClosed(this.pc);
    }

    async waitConnected() {
        await waitIceConnected(this.pc);
        await waitConnected(this.pc);
    }
}

export async function createRTCPeerConnectionSink(
    clientSignalingSession: RTCSignalingSession,
    console: Console,
    audioDirection: 'sendrecv' | 'sendonly' | 'recvonly',
    mo: MediaObject,
    requireOpus: boolean,
    maximumCompatibilityMode: boolean,
    configuration: RTCConfiguration,
    weriftConfiguration: Partial<PeerConfig>,
    clientOffer = true,
) {
    const clientOptions = await legacyGetSignalingSessionOptions(clientSignalingSession);
    // console.log('remote options', clientOptions);

    const connection = new WebRTCConnectionManagement(console, clientSignalingSession, requireOpus, maximumCompatibilityMode, clientOptions, {
        configuration,
        weriftConfiguration,
    });

    const track = await connection.addTrack(mo, {
        audioDirection,
    });

    track.control.killed.promise.then(() => {
        track.cleanup(false);
        connection.pc.close();
    });

    const setup: Partial<RTCAVSignalingSetup> = {
        audio: {
            direction: audioDirection,
        },
        video: {
            direction: 'recvonly',
        },
        configuration,
    };

    connection.negotiateRTCSignalingSessionInternal(setup, clientOffer);

    return track.control;
}
