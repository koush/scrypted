interface TimedChunk {
    time?: number;
    type: string;
    chunks: Buffer[];
}

export function getObservedVideoPeakBitrate(chunks: TimedChunk[], codec: string) {
    const windowMs = 1000;
    if (!chunks.length || chunks[chunks.length - 1].time - chunks[0].time < windowMs)
        return;

    const video = chunks.filter(chunk => chunk.type === codec);
    let first = 0;
    let bytes = 0;
    let peak = 0;
    for (let last = 0; last < video.length; last++) {
        const current = video[last];
        bytes += current.chunks[current.chunks.length - 1].length;
        while (current.time - video[first].time >= windowMs) {
            const expired = video[first++];
            bytes -= expired.chunks[expired.chunks.length - 1].length;
        }
        peak = Math.max(peak, bytes);
    }
    if (peak)
        return peak * 8;
}
