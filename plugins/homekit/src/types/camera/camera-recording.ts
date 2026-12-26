
import { getDebugModeH264EncoderArgs } from "@scrypted/common/src/ffmpeg-hardware-acceleration";
import { addVideoFilterArguments } from "@scrypted/common/src/ffmpeg-helpers";
import { FFmpegFragmentedMP4Session, parseFragmentedMP4, startFFMPegFragmentedMP4Session } from '@scrypted/common/src/ffmpeg-mp4-parser-session';
import { ffmpegLogInitialOutput, safeKillFFmpeg } from '@scrypted/common/src/media-helpers';
import { timeoutPromise } from "@scrypted/common/src/promise-utils";
import sdk, { AudioSensor, FFmpegInput, MotionSensor, ScryptedDevice, ScryptedInterface, ScryptedMimeTypes, VideoCamera } from '@scrypted/sdk';
import child_process from "child_process";
import fs from 'fs';
import { mkdirp } from 'mkdirp';
import net from 'net';
import path from 'path';
import { Duplex, Readable, Writable } from 'stream';
import { } from '../../common';
import { AudioRecordingCodecType, CameraRecordingConfiguration, RecordingPacket } from '../../hap';
import type { HomeKitPlugin } from "../../main";
import { createFragmentClock } from './camera-cmaf';
import { getDebugMode } from "./camera-debug-mode-storage";
import { MultiLensRecording, packageVideoEncoder, recordingFragmentSeconds, silenceInput, silentRecordingTracks } from './camera-package';
import { HksvVideoClip, VIDEO_CLIPS_NATIVE_ID, getCameraRecordingFiles } from './camera-recording-files';
import { FORCE_OPUS, checkCompatibleCodec, transcodingDebugModeWarning } from './camera-utils';
import { NAL_TYPE_DELIMITER, NAL_TYPE_FU_A, NAL_TYPE_IDR, NAL_TYPE_PPS, NAL_TYPE_SEI, NAL_TYPE_SPS, NAL_TYPE_STAP_A } from "./h264-packetizer";

const { log, mediaManager, deviceManager } = sdk;

export const iframeIntervalSeconds = 4;
// have seen strange issues where homekit never terminates the video.
const maxVideoDuration = 3 * 60 * 1000;

const allowedNaluTypes = [
    NAL_TYPE_STAP_A,
    NAL_TYPE_SPS,
    NAL_TYPE_PPS,
    NAL_TYPE_SEI,
    NAL_TYPE_DELIMITER,
];

const AudioRecordingSamplerateValues = {
    0: 8,
    1: 16,
    2: 24,
    3: 32,
    4: 44.1,
    5: 48,
};

async function checkMp4StartsWithKeyFrame(console: Console, mp4: Buffer) {
    const cp = child_process.spawn(await mediaManager.getFFmpegPath(), [
        '-hide_banner',
        '-f', 'mp4',
        '-i', 'pipe:3',
        '-vcodec', 'copy',
        '-f', 'h264',
        'pipe:4',
    ], {
        stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe'],
    });
    ffmpegLogInitialOutput(console, cp);
    const input = cp.stdio[3] as Writable;
    input.write(mp4);
    input.end();

    const output = cp.stdio[4] as Readable;

    const buffers: Buffer[] = [];
    output.on('data', data => buffers.push(data));

    try {
        await timeoutPromise(1000, new Promise(resolve => cp.on('exit', resolve)));
        const h264 = Buffer.concat(buffers);
        let offset = 0;
        let countedZeroes = 0;
        while (offset < h264.length - 6) {
            const byte = h264[offset];
            if (byte === 0) {
                countedZeroes = Math.min(4, countedZeroes + 1);
                offset++;
                continue;
            }

            if (countedZeroes < 2) {
                countedZeroes = 0;
                offset++
                continue;
            }

            countedZeroes = 0;
            if (byte !== 1) {
                offset++;
                continue;
            }

            offset++;

            let naluType = h264.readUInt8(offset) & 0x1f;
            if (naluType === NAL_TYPE_FU_A) {
                offset++;
                naluType = h264.readUInt8(offset) & 0x1f;
            }

            if (naluType === NAL_TYPE_IDR)
                return true;

            if (allowedNaluTypes.includes(naluType)) {
                offset++;
                continue;
            }
            console.warn('skipping mp4 fragment: non idr frame', naluType);
            return false;
        }
        console.warn('skipping mp4 fragment: no idr frame found');
        return false;
    }
    catch (e) {
        console.warn('skipping mp4 fragment: error', e);
        return false;
    }
}

export async function* handleFragmentsRequests(streamId: number, device: ScryptedDevice & VideoCamera & MotionSensor & AudioSensor,
    configuration: CameraRecordingConfiguration, console: Console, homekitPlugin: HomeKitPlugin, signal: AbortSignal,
    multiLens?: MultiLensRecording): AsyncGenerator<RecordingPacket> {

    // homekitPlugin.storageSettings.values.lastKnownHomeHub = connection.remoteAddress;

    // console.log(device.name, 'recording session starting', connection.remoteAddress, configuration);

    if (signal.aborted)
        return;
    const storage = deviceManager.getMixinStorage(device.id, undefined);
    const debugMode = getDebugMode(storage);
    const saveRecordings = !multiLens?.packageTier && debugMode.recording;

    // request more than needed, and determine what to do with the fragments after receiving them.
    const prebuffer = multiLens ? configuration.prebufferLength + recordingFragmentSeconds * 1000 : configuration.prebufferLength * 2.5;
    const recordAudio = multiLens?.recordingAudioActive();

    const media = await device.getVideoStream({
        destination: 'remote-recorder',
        video :{
            codec: multiLens ? 'h265' : 'h264',
            alternateCodecs: ['h264', 'h265'],
        },
        audio: recordAudio === false ? null : {
            codec: 'aac',
        },
        prebuffer,
        container: 'mp4',
    });
    const receivedAt = Date.now();
    const ffmpegInput = JSON.parse((await mediaManager.convertMediaObjectToBuffer(media, ScryptedMimeTypes.FFmpegInput)).toString()) as FFmpegInput;
    if (signal.aborted)
        return;
    const buffered = ffmpegInput.mediaStreamOptions?.prebuffer || 0;
    const noAudio = multiLens ? !recordAudio || !ffmpegInput.mediaStreamOptions?.audio : ffmpegInput.mediaStreamOptions?.audio === null;
    const audioCodec = ffmpegInput.mediaStreamOptions?.audio?.codec;
    const videoCodec = ffmpegInput.mediaStreamOptions?.video?.codec;

    const packageEncoder = multiLens?.packageTier && packageVideoEncoder(ffmpegInput.mediaStreamOptions?.video, multiLens.packageTier, recordingFragmentSeconds);
    const isHevc = !!packageEncoder || videoCodec?.toLowerCase() === 'h265' || videoCodec?.toLowerCase() === 'hevc';

    const isDefinitelyNotAAC = !audioCodec || audioCodec.toLowerCase().indexOf('aac') === -1;
    // Multi-lens upload commands reference producer timestamps. Even a ready-made
    // fMP4 prebuffer can lack PRFT, so remux both feeds to supply it.
    const needsFFmpeg = !!multiLens || debugMode.video
        || !ffmpegInput.url.startsWith('tcp://')
        || ffmpegInput.container !== 'mp4'
        || noAudio;

    if (debugMode.video || debugMode.video)
        transcodingDebugModeWarning();

    let session: FFmpegFragmentedMP4Session & { socket?: Duplex };

    if (!needsFFmpeg) {
        console.log('prebuffer is tcp/mp4/h264/aac compatible. using direct tcp.');
        const socketUrl = new URL(ffmpegInput.url);
        const socket = net.connect(parseInt(socketUrl.port), socketUrl.hostname);
        session = {
            socket,
            cp: undefined,
            generator: parseFragmentedMP4(socket, 30000),
        }
    }
    else {
        const inputArguments: string[] = [];
        const request: any = {
            video: {
                width: configuration.videoCodec.resolution[0],
                height: configuration.videoCodec.resolution[1],
                fps: configuration.videoCodec.resolution[2],
                max_bit_rate: configuration.videoCodec.parameters.bitRate,
            }
        }

        // ffmpeg's native opus decoder mis-parses SILK in-band FEC (LBRR) frames,
        // which Ring cameras send, and outputs loud bursts of noise. libopus decodes them correctly.
        if (audioCodec?.toLowerCase() === 'opus')
            inputArguments.push('-c:a', 'libopus');
        inputArguments.push(...ffmpegInput.inputArguments);

        if (noAudio) {
            console.log(device.name, 'adding dummy audio track');
            const silence = path.resolve(process.env.SCRYPTED_PLUGIN_VOLUME, 'zip/unzipped/fs/silence.mp4');
            inputArguments.push(...silenceInput(silence, multiLens && buffered));
        }

        let audioArgs: string[];
        if (!noAudio && (isDefinitelyNotAAC || debugMode.audio)) {
            if (!debugMode.audio)
                console.warn('Recording audio is not explicitly AAC, forcing transcoding. Setting audio output to AAC is recommended.', audioCodec);

            let aacLowEncoder = 'aac';
            const forceOpus = FORCE_OPUS;
            if (!forceOpus) {
                aacLowEncoder = 'libfdk_aac';
            }

            audioArgs = [
                ...(configuration.audioCodec.type === AudioRecordingCodecType.AAC_LC ?
                    ['-acodec', aacLowEncoder, '-profile:a', 'aac_low'] :
                    ['-acodec', 'libfdk_aac', '-profile:a', 'aac_eld']),
                '-ar', `${AudioRecordingSamplerateValues[configuration.audioCodec.samplerate]}k`,
                // technically, this should be used for VBR (which this plugin offers).
                // will see about changing it later.
                // '-q:a', '3',
                // this is used for CBR.
                '-b:a', `${configuration.audioCodec.bitrate}k`,
                '-ac', `${configuration.audioCodec.audioChannels}`
            ];
        }
        else {
            audioArgs = [
                '-acodec', 'copy',
                '-bsf:a', 'aac_adtstoasc',
            ];
        }

        const videoArgs: string[] = [];
        if (multiLens && noAudio)
            videoArgs.push(...silentRecordingTracks(inputArguments));
        if (packageEncoder) {
            videoArgs.push(...packageEncoder, '-tag:v', 'hvc1');
        }
        else if (debugMode.video && !multiLens?.packageTier) {
            videoArgs.push(...getDebugModeH264EncoderArgs());
            const videoRecordingFilter = `scale=w='min(${configuration.videoCodec.resolution[0]},iw)':h=-2`;
            addVideoFilterArguments(videoArgs, videoRecordingFilter);
            videoArgs.push(
                '-b:v', `${configuration.videoCodec.parameters.bitRate}k`,
                "-bufsize", (2 * request.video.max_bit_rate).toString() + "k",
                "-maxrate", request.video.max_bit_rate.toString() + "k",
                // used to use this but switched to group of picture (gop) instead.
                // '-force_key_frames', `expr:gte(t,n_forced*${iframeIntervalSeconds})`,
                '-g', `${iframeIntervalSeconds * request.video.fps}`,
                '-r', `${request.video.fps}`,
            );
        }
        else {
            if (!isHevc)
                checkCompatibleCodec(console, device, videoCodec);
            videoArgs.push(
                '-vcodec', 'copy',
            );
            if (isHevc)
                videoArgs.push('-tag:v', 'hvc1');
        }

        // The HSV3 HDS receiver expects producer reference time on media fragments.
        if (isHevc || multiLens)
            videoArgs.push('-write_prft', 'wallclock');

        console.log(`motion recording starting`);
        session = await startFFMPegFragmentedMP4Session(inputArguments, audioArgs, videoArgs, console);
    }

    const start = Date.now();
    let recordingFile: Writable;
    const saveFragment = async (i: number, fragment: Buffer) => {
        if (!saveRecordings)
            return;

        try {
            const duration = Date.now() - start;
            const {
                clipId,
                savePath,
                metadataPath,
                mp4Path
            } = await getCameraRecordingFiles(device.id, start);
            await mkdirp(savePath);
            if (!recordingFile)
                recordingFile = fs.createWriteStream(mp4Path);
            recordingFile.write(fragment);
            const metadata: HksvVideoClip = {
                id: clipId,
                startTime: start,
                duration,
                fragments: i + 1,
            };
            await fs.promises.writeFile(metadataPath, Buffer.from(JSON.stringify(metadata)));
        }
        catch (e) {
            console.error('error saving hksv fragment', e);
        }
    };

    // this will cause the generator to close/throw.
    const cleanupPipes = () => {
        socket?.destroy();
        safeKillFFmpeg(cp);
    }

    let isLast = false;
    console.log(`motion recording started`);
    const { socket, cp, generator } = session;
    signal.addEventListener('abort', cleanupPipes, { once: true });
    const videoTimeout = setTimeout(() => {
        console.error('homekit secure video max duration reached');
        isLast = true;
        setTimeout(cleanupPipes, 10000);
    }, maxVideoDuration);

    let pending: Buffer[] = [];
    try {
        if (signal.aborted)
            return;
        let i = 0;
        // if ffmpeg is being used to parse a prebuffered stream that is NOT mp4 (despite our request),
        // it seems that ffmpeg may output a bad first fragment. it may be missing various codec informations or
        // it may start on a non keyframe. HAP requires every fragment start on a keyframe.

        // ffmpeg will also toss the first keyframe/segment when reading from rtsp (a live source).
        // seems it is due to needing to continue reading the input while readying decoders or muxers or something.
        // this may result in the prebuffer being lost.

        // lossy sources like rtp/udp may also exihibit missing keyframes with bad packet loss.

        // hap will also terminate the connection if too much prebuffer is sent too quickly.
        let checkMp4 = ffmpegInput.container !== 'mp4';
        // without prebuffer, the first fragment is the start of the motion event.
        let needSkip = multiLens ? buffered > configuration.prebufferLength : !!buffered;
        let clock: ReturnType<typeof createFragmentClock>;
        let ftyp: Buffer[];
        let moov: Buffer[];

        for await (const box of generator) {
            if (signal.aborted || (recordAudio && !multiLens.recordingAudioActive()))
                return;
            
            const { header, type, data } = box;
            // console.log('motion fragment box', type);

            if (checkMp4 && !ftyp && type === 'ftyp')
                ftyp = [header, data];
            if (checkMp4 && !moov && type === 'moov')
                moov = [header, data];
            if (type === 'mdat' && checkMp4) {
                checkMp4 = false;
                // pending will contain the moof
                try {
                    if (false && !await checkMp4StartsWithKeyFrame(console, Buffer.concat([...ftyp, ...moov, ...pending, header, data]))) {
                        needSkip = false;
                        pending = [];
                        continue;
                    }
                }
                finally {
                    ftyp = undefined;
                    moov = undefined;
                }
            }

            // tvOS 27 requires zero prft flags for HSV3 recording; FFmpeg's 0x18 flags
            // cause fragment date extraction to fail and can crash homed.
            if ((isHevc || multiLens) && type === 'prft' && data.length >= 4) {
                data.writeUIntBE(0, 1, 3);
                clock?.(data);
            }

            // every moov/moof frame designates an iframe?
            pending.push(header, data);
            if (type === 'moov' || type === 'mdat') {
                if (type === 'mdat' && needSkip) {
                    pending = [];
                    needSkip = false;
                    continue;
                }
                if (signal.aborted)
                    return;
                const fragment = Buffer.concat(pending);
                if (multiLens && type === 'moov')
                    clock = createFragmentClock(fragment, receivedAt - buffered);
                saveFragment(i, fragment);
                pending = [];
                console.log(`motion fragment #${++i} sent. size:`, fragment.length);
                const wasLast = isLast;
                const recordingPacket: RecordingPacket = {
                    data: fragment,
                    isLast,
                }
                yield recordingPacket;
                if (wasLast)
                    break;
            }
        }
    }
    catch (e) {
        if (!signal.aborted)
            console.log(`motion recording error ${e}`);
    }
    finally {
        console.log(`motion recording finished`);
        signal.removeEventListener('abort', cleanupPipes);
        clearTimeout(videoTimeout);
        cleanupPipes();
        recordingFile?.end();
        recordingFile?.destroy();
        if (saveRecordings) {
            homekitPlugin.cameraMixins.get(device.id)?.onDeviceEvent(ScryptedInterface.VideoClips, undefined);
            deviceManager.onDeviceEvent(VIDEO_CLIPS_NATIVE_ID, ScryptedInterface.VideoClips, undefined);
        }
    }
}
