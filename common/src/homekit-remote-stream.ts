import type { ResponseMediaStreamOptions, RTCSignalingOptions, VideoCamera } from '@scrypted/sdk';

// Optional extension shared by HomeKit, Rebroadcast, and WebRTC. Providers
// without Rebroadcast can ignore the probe and return their usual options.
export type HomeKitRemoteVideoCamera = VideoCamera & {
    getVideoStreamOptions(options?: { probeDestination: 'remote' }): Promise<HomeKitRemoteStreamOptions[]>;
};

export interface HomeKitRemoteStreamOptions extends ResponseMediaStreamOptions {
    // Highest observed one-second video bitrate in bits per second.
    observedVideoPeakBitrate?: number;
}

export interface HomeKitRTCSignalingOptions extends RTCSignalingOptions {
    // Hold the source advertised in the offer across ICE and forwarder setup.
    homeKitRemoteStreamId?: string;
}
