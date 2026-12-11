// Holds back audio on a WebRTC -> RTSP bridge until the first video keyframe.
//
// Some WebRTC senders (Ring, via its SIP gateway) flush several seconds of
// buffered audio in the first few milliseconds of a session, before the first
// H.264 keyframe has arrived. ffmpeg's stream probing stops after 5 s of media
// timestamps on any stream, so the backlog can end probing before a decodable
// video frame is seen: "Could not find codec parameters ... unspecified size"
// -> "dimensions not set" -> "Conversion failed!".
// https://github.com/koush/scrypted/issues/2120
//
// The backlog is stale audio anyway, so it is dropped. The gate opens once the
// first keyframe is complete: the packet with the RTP marker bit set (end of
// frame), or, for senders that don't set the marker, the first packet of the
// next frame. If no keyframe arrives within timeoutMs of the first media packet,
// audio is let through regardless.

const H264_NAL_TYPE_IDR = 5;
const H264_NAL_TYPE_STAP_A = 24;
const H264_NAL_TYPE_FU_A = 28;

// True if this H.264 RTP payload carries (part of) an IDR slice: a single-NAL
// IDR, a STAP-A containing one, or any FU-A fragment of one.
export function containsH264Idr(payload: Buffer): boolean {
    if (!payload?.length)
        return false;
    const naluType = payload[0] & 0x1f;
    if (naluType === H264_NAL_TYPE_IDR)
        return true;
    if (naluType === H264_NAL_TYPE_FU_A)
        return payload.length >= 2 && (payload[1] & 0x1f) === H264_NAL_TYPE_IDR;
    if (naluType === H264_NAL_TYPE_STAP_A) {
        let pos = 1;
        while (pos + 2 < payload.length) {
            const length = payload.readUInt16BE(pos);
            pos += 2;
            if (length === 0)
                continue;
            if ((payload[pos] & 0x1f) === H264_NAL_TYPE_IDR)
                return true;
            pos += length;
        }
    }
    return false;
}

export class KeyframeAudioGate {
    droppedAudioPackets = 0;
    private open = false;
    private idrTimestamp: number | undefined;
    private firstPacketTime: number | undefined;
    private readonly timeoutMs: number;
    private readonly now: () => number;

    constructor(options?: { timeoutMs?: number, now?: () => number }) {
        this.timeoutMs = options?.timeoutMs ?? 3000;
        this.now = options?.now ?? Date.now;
    }

    get isOpen() {
        return this.open;
    }

    private touch() {
        if (this.firstPacketTime === undefined)
            this.firstPacketTime = this.now();
    }

    // Call for every incoming video RTP packet. Returns true only on the packet
    // that opens the gate.
    onVideoPacket(payload: Buffer, timestamp: number, marker: boolean): boolean {
        this.touch();
        if (this.open)
            return false;

        // a new frame started after a keyframe was seen: the keyframe is complete.
        if (this.idrTimestamp !== undefined && timestamp !== this.idrTimestamp)
            return this.open = true;

        if (containsH264Idr(payload))
            this.idrTimestamp = timestamp;

        if (marker && this.idrTimestamp === timestamp)
            return this.open = true;

        return false;
    }

    // Call once per incoming audio RTP packet; forward it only if this returns true.
    allowAudio(): boolean {
        this.touch();
        if (!this.open && this.now() - this.firstPacketTime! >= this.timeoutMs)
            this.open = true;
        if (!this.open)
            this.droppedAudioPackets++;
        return this.open;
    }
}

interface SerializablePacket {
    serialize(): Buffer;
}

interface VideoPacket extends SerializablePacket {
    payload: Buffer;
    timestamp: number;
    marker: boolean;
}

// The per-session wiring used by the WebRTC -> RTSP bridge: every video packet
// is forwarded, audio only once the gate is open. Create one per session.
export function createAudioGateForwarder(options: {
    sendAudio: (packet: Buffer) => void,
    sendVideo: (packet: Buffer) => void,
    log: (...args: any[]) => void,
    timeoutMs?: number,
}) {
    const gate = new KeyframeAudioGate({ timeoutMs: options.timeoutMs });
    return {
        gate,
        video(packet: VideoPacket) {
            if (gate.onVideoPacket(packet.payload, packet.timestamp, packet.marker))
                options.log('first video keyframe complete, audio gate opened; dropped audio packets:', gate.droppedAudioPackets);
            options.sendVideo(packet.serialize());
        },
        audio(packet: SerializablePacket) {
            const wasOpen = gate.isOpen;
            if (!gate.allowAudio())
                return;
            if (!wasOpen)
                options.log('audio gate opened by timeout, no video keyframe; dropped audio packets:', gate.droppedAudioPackets);
            options.sendAudio(packet.serialize());
        },
    };
}

// Ask the sender for a keyframe right away, then every intervalMs, until the
// returned stop function is called. Errors sending a request are ignored so
// one failure doesn't end the schedule.
export function startKeyframeRequests(request: () => void, intervalMs: number, timers: {
    setInterval: (fn: () => void, ms: number) => any,
    clearInterval: (handle: any) => void,
} = { setInterval, clearInterval }): () => void {
    const safeRequest = () => {
        try {
            request();
        }
        catch (e) {
        }
    };
    safeRequest();
    const handle = timers.setInterval(safeRequest, intervalMs);
    return () => timers.clearInterval(handle);
}
