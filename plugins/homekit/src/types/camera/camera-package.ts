import type { VideoStreamOptions } from '@scrypted/sdk';
import { CameraVideoQuality, SecureVideoVideoTier } from '../../hap';

export interface MultiLensRecording {
    packageTier?: SecureVideoVideoTier;
    recordingAudioActive(): boolean;
}

export const recordingFragmentSeconds = 2;

// Let the silence track catch up with buffered video, then pace it in real time.
export function silenceInput(silence: string, prebuffer?: number) {
    const burst = prebuffer > 0 ? ['-readrate_initial_burst', String(prebuffer / 1000)] : [];
    return ['-re', ...burst, '-stream_loop', '-1', '-i', silence];
}

// The source may still include its microphone after audio: null. Map only
// the silence file appended after the camera's input(s).
export function silentRecordingTracks(inputArguments: string[]) {
    const silence = inputArguments.filter(arg => arg === '-i').length - 1;
    return ['-map', '0:v:0', '-map', `${silence}:a:0`, '-shortest'];
}

// A package camera may offer only one large, low frame rate stream. Preserve
// its aspect ratio and use distinct tier identifiers from the main camera.
export function packageVideoTiers(video: VideoStreamOptions = {}): SecureVideoVideoTier[] {
    const { width, height } = video;
    if (![width, height].every(value => Number.isInteger(value) && value >= 64))
        throw new Error('Missing package camera dimensions');
    const scale = Math.min(1, 1600 / width, 1200 / height);
    const tier = (identifier: number, quality: CameraVideoQuality, fraction: number, targetAverageBitrate: number, peakBitrate: number) => ({
        identifier, quality, frameRate: 15, targetAverageBitrate, peakBitrate,
        width: 2 * Math.round(width * scale * fraction / 2),
        height: 2 * Math.round(height * scale * fraction / 2),
    });
    return [
        tier(4, CameraVideoQuality.HIGH, 1, 1650, 1800),
        tier(5, CameraVideoQuality.MEDIUM, 0.6, 750, 800),
        tier(6, CameraVideoQuality.LOW, 0.3, 180, 190),
    ];
}

// FFmpeg arguments for a package stream that does not match the requested
// tier. Scale before duplicating frames on slow (e.g. 3 fps) cameras.
export function packageVideoEncoder(video: VideoStreamOptions, tier: SecureVideoVideoTier, keyframeSeconds = 1) {
    const { width, height, frameRate, targetAverageBitrate, peakBitrate } = tier;
    if (video?.codec === 'h265' && video.width === width && video.height === height
        && video.fps === frameRate && video.bitrate <= peakBitrate * 1000)
        return;
    const interval = frameRate * keyframeSeconds;
    return [
        '-vf', `scale=${width}:${height}:flags=fast_bilinear,setsar=1,fps=${frameRate}`,
        '-c:v', 'libx265', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast', '-tune', 'zerolatency', '-forced-idr', '1',
        '-x265-params', `pools=2:frame-threads=1:keyint=${interval}:min-keyint=${interval}:scenecut=0:log-level=error`,
        '-b:v', `${targetAverageBitrate}k`, '-maxrate', `${peakBitrate}k`, '-bufsize', `${peakBitrate}k`,
    ];
}
