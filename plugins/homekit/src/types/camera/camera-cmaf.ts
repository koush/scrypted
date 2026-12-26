import { FFmpegFragmentedMP4Session, parseFragmentedMP4, startFFMPegFragmentedMP4Session } from '@scrypted/common/src/ffmpeg-mp4-parser-session';
import { safeKillFFmpeg } from '@scrypted/common/src/media-helpers';
import sdk, { AudioSensor, FFmpegInput, MotionSensor, ScryptedDevice, ScryptedMimeTypes, VideoCamera } from '@scrypted/sdk';
import net from 'net';
import path from 'path';
import { Duplex } from 'stream';
import type { CMAFClipRequest, CMAFRecordingDelegate, CMAFSegment } from '../../hap';
import { MultiLensRecording, packageVideoEncoder, recordingFragmentSeconds, silenceInput, silentRecordingTracks } from './camera-package';

const { mediaManager } = sdk;

const NTP_EPOCH_OFFSET_SECONDS = 2_208_988_800;
const MIN_PREBUFFER_MS = 6000;
const MAX_PREBUFFER_MS = 10000;

interface Box {
    type: string;
    payloadStart: number;
    payloadEnd: number;
    end: number;
}

function readBoxes(buffer: Buffer, start = 0, end = buffer.length): Box[] {
    const boxes: Box[] = [];
    let offset = start;
    while (offset + 8 <= end) {
        let size = buffer.readUInt32BE(offset);
        const type = buffer.toString('ascii', offset + 4, offset + 8);
        let headerSize = 8;
        if (size === 1) {
            if (offset + 16 > end)
                break;
            const high = buffer.readUInt32BE(offset + 8);
            const low = buffer.readUInt32BE(offset + 12);
            size = high * 0x100000000 + low;
            headerSize = 16;
        }
        else if (size === 0) {
            size = end - offset;
        }
        if (size < headerSize || offset + size > end)
            break;
        boxes.push({
            type,
            payloadStart: offset + headerSize,
            payloadEnd: offset + size,
            end: offset + size,
        });
        offset += size;
    }
    return boxes;
}

function flagsOf(buffer: Buffer, payloadStart: number): number {
    return buffer.readUIntBE(payloadStart + 1, 3);
}

// A recording can use a different codec and resolution from the advertised live tier.
function recordingMedia(init: Buffer, bitrate: number) {
    let boxes = readBoxes(init);
    for (const type of ['moov', 'trak', 'mdia', 'minf', 'stbl', 'stsd']) {
        boxes = boxes.filter(box => box.type === type)
            .flatMap(box => readBoxes(init, box.payloadStart + (type === 'stsd' ? 8 : 0), box.end));
    }
    const entry = boxes.find(box => ['hvc1', 'hev1', 'avc1'].includes(box.type));
    if (!entry || entry.payloadStart + 78 > entry.end)
        throw new Error('Missing recording video sample entry');
    const config = readBoxes(init, entry.payloadStart + 78, entry.end).find(box => box.type === 'hvcC' || box.type === 'avcC');
    if (!config || config.payloadStart + 4 > config.end)
        throw new Error('Missing recording video codec configuration');
    const data = init.subarray(config.payloadStart, config.end);
    const codecs = config.type === 'avcC' ? 'avc1.' + data.toString('hex', 1, 4) : hevcCodec(data, entry.type);
    return { codecs, width: init.readUInt16BE(entry.payloadStart + 24), height: init.readUInt16BE(entry.payloadStart + 26), bitrate };
}

function hevcCodec(init: Buffer, codec: string) {
    if (init.length < 13 || init[0] !== 1)
        return codec;
    const profile = init[1];
    const space = ['', 'A', 'B', 'C'][profile >> 6];
    let compatibility = 0;
    const flags = init.readUInt32BE(2);
    for (let bit = 0; bit < 32; bit++)
        compatibility = (compatibility << 1) | ((flags >>> bit) & 1);
    const constraints = [...init.subarray(6, 12)];
    while (constraints[constraints.length - 1] === 0)
        constraints.pop();
    return [codec, space + (profile & 31), (compatibility >>> 0).toString(16),
        (profile & 32 ? 'H' : 'L') + init[12], ...constraints.map(byte => byte.toString(16).padStart(2, '0'))].join('.');
}

function parseTrackTimescales(init: Buffer): Map<number, number> {
    const timescales = new Map<number, number>();
    for (const moov of readBoxes(init).filter(box => box.type === 'moov')) {
        for (const trak of readBoxes(init, moov.payloadStart, moov.end).filter(box => box.type === 'trak')) {
            let trackId: number;
            let timescale: number;
            for (const child of readBoxes(init, trak.payloadStart, trak.end)) {
                if (child.type === 'tkhd') {
                    const version = init[child.payloadStart];
                    trackId = init.readUInt32BE(child.payloadStart + (version === 1 ? 20 : 12));
                }
                else if (child.type === 'mdia') {
                    for (const mdiaChild of readBoxes(init, child.payloadStart, child.end)) {
                        if (mdiaChild.type !== 'mdhd')
                            continue;
                        const version = init[mdiaChild.payloadStart];
                        timescale = init.readUInt32BE(mdiaChild.payloadStart + (version === 1 ? 20 : 12));
                    }
                }
            }
            if (trackId !== undefined && timescale)
                timescales.set(trackId, timescale);
        }
    }
    return timescales;
}

// FFmpeg stamps buffered fragments at mux time. Anchor the media timeline to the
// source's reported prebuffer instead, including any discarded lead-in.
export function createFragmentClock(init: Buffer, startMs: number, timescales = parseTrackTimescales(init)) {
    let first: number;
    return (prft: Buffer) => {
        if (prft.length < (prft[0] === 1 ? 24 : 20))
            return;
        const scale = timescales.get(prft.readUInt32BE(4));
        if (!scale)
            return;
        const ticks = prft[0] === 1 ? Number(prft.readBigUInt64BE(16)) : prft.readUInt32BE(16);
        const ms = ticks * 1000 / scale;
        first ??= ms;
        const time = Math.round(startMs + ms - first);
        prft.writeBigUInt64BE((BigInt(time) + BigInt(NTP_EPOCH_OFFSET_SECONDS) * 1000n) * (1n << 32n) / 1000n, 8);
        return time;
    };
}

function adjustFragment(fragment: Buffer, timescales: Map<number, number>, baselines: Map<number, bigint>): number {
    const boxes = readBoxes(fragment);
    const moof = boxes.find(box => box.type === 'moof');
    if (!moof)
        return recordingFragmentSeconds;

    let durationSeconds = 0;
    for (const traf of readBoxes(fragment, moof.payloadStart, moof.end).filter(box => box.type === 'traf')) {
        const children = readBoxes(fragment, traf.payloadStart, traf.end);
        const tfhd = children.find(box => box.type === 'tfhd');
        if (!tfhd)
            continue;
        const tfhdFlags = flagsOf(fragment, tfhd.payloadStart);
        const trackId = fragment.readUInt32BE(tfhd.payloadStart + 4);
        let defaultSampleDuration = 0;
        let offset = tfhd.payloadStart + 8;
        if (tfhdFlags & 0x1)
            offset += 8;
        if (tfhdFlags & 0x2)
            offset += 4;
        if (tfhdFlags & 0x8) {
            defaultSampleDuration = fragment.readUInt32BE(offset);
            offset += 4;
        }

        let durationTicks = 0;
        for (const trun of children.filter(box => box.type === 'trun')) {
            const trunFlags = flagsOf(fragment, trun.payloadStart);
            const count = fragment.readUInt32BE(trun.payloadStart + 4);
            let trunOffset = trun.payloadStart + 8;
            if (trunFlags & 0x1)
                trunOffset += 4;
            if (trunFlags & 0x4)
                trunOffset += 4;
            if (trunFlags & 0x100) {
                const stride = (trunFlags & 0x100 ? 4 : 0)
                    + (trunFlags & 0x200 ? 4 : 0)
                    + (trunFlags & 0x400 ? 4 : 0)
                    + (trunFlags & 0x800 ? 4 : 0);
                for (let i = 0; i < count; i++)
                    durationTicks += fragment.readUInt32BE(trunOffset + i * stride);
            }
            else {
                durationTicks += defaultSampleDuration * count;
            }
        }
        const timescale = timescales.get(trackId);
        if (timescale && durationTicks)
            durationSeconds = Math.max(durationSeconds, durationTicks / timescale);

        const tfdt = children.find(box => box.type === 'tfdt');
        if (tfdt) {
            const tfdtStart = tfdt.payloadStart;
            const version = fragment[tfdtStart];
            const current = version === 1 ? fragment.readBigUInt64BE(tfdtStart + 4) : BigInt(fragment.readUInt32BE(tfdtStart + 4));
            let baseline = baselines.get(trackId);
            if (baseline === undefined) {
                baseline = current;
                baselines.set(trackId, baseline);
            }
            const adjusted = current - baseline;
            if (version === 1)
                fragment.writeBigUInt64BE(adjusted, tfdtStart + 4);
            else
                fragment.writeUInt32BE(Number(adjusted), tfdtStart + 4);
        }
    }

    for (const prft of boxes.filter(box => box.type === 'prft')) {
        const version = fragment[prft.payloadStart];
        const trackId = fragment.readUInt32BE(prft.payloadStart + 4);
        const baseline = baselines.get(trackId);
        if (baseline === undefined)
            continue;
        const mediaTimeOffset = prft.payloadStart + 16;
        if (version === 1) {
            const adjusted = fragment.readBigUInt64BE(mediaTimeOffset) - baseline;
            fragment.writeBigUInt64BE(adjusted, mediaTimeOffset);
        }
        else {
            const adjusted = BigInt(fragment.readUInt32BE(mediaTimeOffset)) - baseline;
            fragment.writeUInt32BE(Number(adjusted), mediaTimeOffset);
        }
    }

    return durationSeconds || recordingFragmentSeconds;
}

function ntpToMs(ntp: bigint | undefined): number | undefined {
    if (ntp === undefined || ntp < 1n << 32n)
        return undefined;
    const seconds = Number(ntp >> 32n) - NTP_EPOCH_OFFSET_SECONDS;
    const fraction = Number(ntp & 0xffffffffn) / 0x100000000;
    return (seconds + fraction) * 1000;
}

export function createCMAFRecordingDelegate(
    device: ScryptedDevice & VideoCamera & MotionSensor & AudioSensor,
    console: Console,
    multiLens?: MultiLensRecording,
): CMAFRecordingDelegate {
    return {
        async *streamClip(request: CMAFClipRequest): AsyncGenerator<CMAFSegment> {
            if (request.signal.aborted)
                return;
            const startMs = ntpToMs(request.command.start) ?? Date.now();
            const prebuffer = Math.min(MAX_PREBUFFER_MS, Math.max(MIN_PREBUFFER_MS, Date.now() - startMs + 6000));
            console.log('HSV3 CMAF stream starting', {
                cmafSessionId: request.cmafSessionId.toString(),
                startMs,
                prebuffer,
            });

            const packageTier = multiLens?.packageTier;
            const recordAudio = multiLens?.recordingAudioActive();
            const media = await device.getVideoStream({
                destination: 'remote-recorder',
                video: {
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
            if (request.signal.aborted)
                return;
            const buffered = ffmpegInput.mediaStreamOptions?.prebuffer || 0;
            const noAudio = multiLens ? !recordAudio || !ffmpegInput.mediaStreamOptions?.audio : ffmpegInput.mediaStreamOptions?.audio === null;
            const audioCodec = ffmpegInput.mediaStreamOptions?.audio?.codec;
            const videoCodec = ffmpegInput.mediaStreamOptions?.video?.codec;
            const packageEncoder = packageTier && packageVideoEncoder(ffmpegInput.mediaStreamOptions?.video, packageTier, recordingFragmentSeconds);
            const isHevc = !!packageEncoder || videoCodec?.toLowerCase() === 'h265' || videoCodec?.toLowerCase() === 'hevc';
            const isAac = audioCodec?.toLowerCase().includes('aac');
            const needsFFmpeg = !!multiLens || !ffmpegInput.url.startsWith('tcp://')
                || ffmpegInput.container !== 'mp4'
                || noAudio
                || (!noAudio && !isAac);

            let session: FFmpegFragmentedMP4Session & { socket?: Duplex };
            if (!needsFFmpeg) {
                const socketUrl = new URL(ffmpegInput.url);
                const socket = net.connect(parseInt(socketUrl.port), socketUrl.hostname);
                session = {
                    socket,
                    cp: undefined,
                    generator: parseFragmentedMP4(socket, 30000),
                };
            }
            else {
                const inputArguments: string[] = [];
                if (audioCodec?.toLowerCase() === 'opus')
                    inputArguments.push('-c:a', 'libopus');
                inputArguments.push(...ffmpegInput.inputArguments);
                if (noAudio) {
                    const silence = path.resolve(process.env.SCRYPTED_PLUGIN_VOLUME, 'zip/unzipped/fs/silence.mp4');
                    inputArguments.push(...silenceInput(silence, multiLens && buffered));
                }

                const audioArgs = (!noAudio && !isAac)
                    ? ['-acodec', 'aac', '-b:a', '64k', '-ar', '32k', '-ac', '1']
                    : ['-acodec', 'copy', '-bsf:a', 'aac_adtstoasc'];
                const videoArgs = packageEncoder || ['-vcodec', 'copy'];
                if (multiLens && noAudio)
                    videoArgs.push(...silentRecordingTracks(inputArguments));
                if (isHevc)
                    videoArgs.push('-tag:v', 'hvc1');
                if (isHevc || multiLens)
                    videoArgs.push('-write_prft', 'wallclock');

                session = await startFFMPegFragmentedMP4Session(inputArguments, audioArgs, videoArgs, console);
            }

            const cleanup = () => {
                session.socket?.destroy();
                safeKillFFmpeg(session.cp);
            };

            let onAbort: (() => void) | undefined;
            const abortPromise = new Promise<{ aborted: true }>(resolve => {
                onAbort = () => resolve({ aborted: true });
                if (request.signal.aborted)
                    onAbort();
                else
                    request.signal.addEventListener('abort', onAbort, { once: true });
            });
            const iterator = session.generator[Symbol.asyncIterator]();

            try {
                let initParts: Buffer[] = [];
                let pending: Buffer[] = [];
                let skipFirstFragment = !multiLens && !!buffered;
                let init: Buffer;
                let clock: ReturnType<typeof createFragmentClock>;
                let fragmentMs = receivedAt - buffered;
                let timescales = new Map<number, number>();
                const baselines = new Map<number, bigint>();

                for (;;) {
                    const next = await Promise.race([iterator.next(), abortPromise]);
                    if ('aborted' in next || next.done || (recordAudio && !multiLens.recordingAudioActive()))
                        break;
                    const { header, type, data } = next.value;

                    if (initParts) {
                        if (isHevc && type === 'prft' && data.length >= 4)
                            data.writeUIntBE(0, 1, 3);
                        initParts.push(header, data);
                        if (type === 'moov') {
                            init = Buffer.concat(initParts);
                            timescales = parseTrackTimescales(init);
                            initParts = undefined;
                            if (multiLens)
                                clock = createFragmentClock(init, fragmentMs, timescales);
                            else
                                yield { type: 'init', data: init, startedAt: new Date(startMs) };
                        }
                        continue;
                    }

                    if ((isHevc || multiLens) && type === 'prft' && data.length >= 4) {
                        data.writeUIntBE(0, 1, 3);
                        fragmentMs = clock?.(data) ?? fragmentMs;
                    }
                    pending.push(header, data);
                    if (type !== 'mdat')
                        continue;

                    const fragment = Buffer.concat(pending);
                    pending = [];
                    if (skipFirstFragment) {
                        skipFirstFragment = false;
                        continue;
                    }
                    const duration = adjustFragment(fragment, timescales, baselines);
                    if (multiLens && init) {
                        // Allow a frame of rounding at keyframe boundaries (including AAC padding).
                        const video = ffmpegInput.mediaStreamOptions?.video;
                        const frameMs = 1000 / (packageTier?.frameRate || video?.fps || 30);
                        if (buffered && request.command.start && fragmentMs + duration * 1000 <= startMs + frameMs) {
                            baselines.clear();
                            fragmentMs += duration * 1000;
                            continue;
                        }
                        const bitrate = packageTier ? packageTier.targetAverageBitrate * 1000 : video?.bitrate || 1700000;
                        yield { type: 'init', data: init, media: recordingMedia(init, bitrate), startedAt: new Date(fragmentMs) };
                        init = undefined;
                    }
                    if (request.signal.aborted || (recordAudio && !multiLens.recordingAudioActive()))
                        return;
                    yield {
                        type: 'media',
                        data: fragment,
                        duration,
                    };
                }
            }
            catch (e) {
                console.log('HSV3 CMAF stream error', e);
                throw e;
            }
            finally {
                if (onAbort)
                    request.signal.removeEventListener('abort', onAbort);
                cleanup();
                await iterator.return?.(undefined).catch(() => undefined);
                console.log('HSV3 CMAF stream finished', { cmafSessionId: request.cmafSessionId.toString() });
            }
        },
        handleUploadResult(cmafSessionId, error, detail) {
            console.log('HSV3 CMAF upload result:', { cmafSessionId: cmafSessionId.toString(), error, detail });
        },
    };
}
