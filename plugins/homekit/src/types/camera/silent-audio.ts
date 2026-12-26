import { execFile } from 'child_process';
import path from 'path';

const initialBurstSupport = new Map<string, Promise<boolean>>();

// readrate_initial_burst was added in FFmpeg 6.1, but SCRYPTED_FFMPEG_PATH and older images may use an earlier version.
function supportsInitialBurst(ffmpegPath: string): Promise<boolean> {
    let supported = initialBurstSupport.get(ffmpegPath);
    if (!supported) {
        supported = new Promise(resolve => {
            execFile(ffmpegPath, ['-hide_banner', '-h', 'long'], { maxBuffer: 10 * 1024 * 1024, timeout: 10000 },
                (error, stdout) => resolve(!error && stdout.includes('-readrate_initial_burst')));
        });
        initialBurstSupport.set(ffmpegPath, supported);
    }
    return supported;
}

/**
 * FFmpeg input arguments that loop a silent track, for recordings from cameras without audio.
 *
 * The loop is paced to real time, as unthrottled silence is buffered without bound when the video stalls.
 * The prebuffered video arrives faster than real time though, so the same amount of silence is allowed
 * to burst. Otherwise the muxer holds the prebuffered video back until the paced silence catches up.
 */
export async function getSilentAudioInputArguments(ffmpegPath: string, pluginVolume: string, prebufferMs?: number): Promise<string[]> {
    const silence = path.resolve(pluginVolume, 'zip/unzipped/fs/silence.mp4');
    const pacing = prebufferMs > 0 && await supportsInitialBurst(ffmpegPath)
        ? ['-readrate', '1', '-readrate_initial_burst', (prebufferMs / 1000).toString()]
        : ['-re'];
    return [...pacing, '-stream_loop', '-1', '-i', silence];
}
