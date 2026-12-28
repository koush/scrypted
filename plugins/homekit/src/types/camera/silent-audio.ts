import path from 'path';

/**
 * FFmpeg input arguments that loop a silent track, for recordings from cameras without audio.
 *
 * The loop is paced to real time, as unthrottled silence is buffered without bound when the video stalls.
 * The prebuffered video arrives faster than real time though, so the same amount of silence is allowed
 * to burst. Otherwise the muxer holds the prebuffered video back until the paced silence catches up.
 */
export function getSilentAudioInputArguments(prebufferMs?: number): string[] {
    const silence = path.resolve(process.env.SCRYPTED_PLUGIN_VOLUME, 'zip/unzipped/fs/silence.mp4');
    const pacing = prebufferMs > 0
        ? ['-readrate', '1', '-readrate_initial_burst', (prebufferMs / 1000).toString()]
        : ['-re'];
    return [...pacing, '-stream_loop', '-1', '-i', silence];
}
