import { Accessory, AudioBitrate, AudioRecordingCodecType, AudioRecordingSamplerate, CameraRecordingDelegate, CameraSensorIntent, CameraStreamingDelegate, CameraVideoQuality, Characteristic, H264Level, H264Profile, MediaContainerType, SecureVideoController, SecureVideoSensorOptions, SecureVideoVideoTier, Service, StreamTierAudioBitDepth, StreamTierAudioSampleRate, StreamTierVideoCodec, uuid, VideoCodecType } from '../../hap';
import type { createMultiTierRtpDelegate } from './camera-multitier-rtp';
import type { createHomeKitWebRTCDelegate } from './camera-webrtc';
import type { CMAFRecordingDelegate } from '../../hap';

// Toggle and redeploy HomeKit to advertise the experimental CMAF services.
export const secureVideoCmafEnabled = true;

export interface PackageCamera {
    id: string;
    tiers: SecureVideoVideoTier[];
    snapshot: CameraStreamingDelegate['handleSnapshotRequest'];
    recordingDelegate: CameraRecordingDelegate;
    cmafDelegate: CMAFRecordingDelegate;
    rtpDelegate: ReturnType<typeof createMultiTierRtpDelegate>;
    webrtcDelegate: ReturnType<typeof createHomeKitWebRTCDelegate>;
}

function wrapSnapshot(snapshot: CameraStreamingDelegate['handleSnapshotRequest'], { width, height }: SecureVideoVideoTier): SecureVideoSensorOptions['snapshot'] {
    return request => new Promise((resolve, reject) => {
        snapshot(request || { width, height }, (error, image) => error ? reject(error) : resolve(image));
    });
}

export function createSecureVideoController(accessory: Accessory,
    snapshot: CameraStreamingDelegate['handleSnapshotRequest'], console: Console,
    recordingDelegate: CameraRecordingDelegate,
    cmafDelegate: CMAFRecordingDelegate,
    createRtpDelegate: (tiers: SecureVideoVideoTier[]) => ReturnType<typeof createMultiTierRtpDelegate>,
    createWebRTCDelegate?: (tiers: SecureVideoVideoTier[]) => ReturnType<typeof createHomeKitWebRTCDelegate>,
    resolution?: number[], packageCamera?: PackageCamera) {
    const encoding = (width: number, height: number, targetAverageBitrate: number, peakBitrate: number) =>
        ({ width, height, frameRate: 30, targetAverageBitrate, peakBitrate });
    const families = [
        {
            ratio: 16 / 9,
            high: [encoding(3840, 2160, 4500, 5000), encoding(2560, 1440, 2800, 3000), encoding(1920, 1080, 1700, 1800)],
            medium: [encoding(1920, 1080, 1700, 1800), encoding(1280, 720, 768, 800)],
            low: [encoding(640, 360, 180, 190)],
        },
        {
            ratio: 4 / 3,
            high: [encoding(1600, 1200, 2800, 3000)],
            medium: [encoding(1440, 1080, 1700, 1800)],
            low: [encoding(640, 480, 180, 190), encoding(320, 240, 180, 190)],
        },
        {
            ratio: 9 / 16,
            high: [encoding(1080, 1920, 1700, 1800)],
            medium: [encoding(720, 1280, 768, 800)],
            low: [encoding(360, 640, 180, 190)],
        },
        {
            ratio: 3 / 4,
            high: [encoding(2400, 3200, 4500, 5000), encoding(1536, 2048, 2800, 3000), encoding(1200, 1600, 1700, 1800)],
            medium: [encoding(1200, 1600, 1700, 1800), encoding(960, 1280, 768, 800)],
            low: [encoding(480, 640, 180, 190)],
        },
        {
            ratio: 1,
            high: [encoding(1440, 1440, 2800, 3000)],
            medium: [encoding(1080, 1080, 1700, 1800)],
            low: [encoding(480, 480, 180, 190)],
        },
    ];

    const [width, height] = resolution?.length >= 2 && resolution.slice(0, 2).every(value => Number.isFinite(value) && value > 0)
        ? resolution : [3840, 2160];
    const aspectRatio = width / height;
    const family = families.reduce((best, family) =>
        Math.abs(family.ratio - aspectRatio) < Math.abs(best.ratio - aspectRatio) ? family : best);
    const bestFit = (candidates: ReturnType<typeof encoding>[]) => {
        const fitting = candidates.filter(tier => tier.width <= width && tier.height <= height);
        return fitting.length
            ? fitting.reduce((best, tier) => tier.width * tier.height > best.width * best.height ? tier : best)
            : candidates.reduce((best, tier) => tier.width * tier.height < best.width * best.height ? tier : best);
    };
    const high = bestFit(family.high);
    const medium = bestFit(family.medium.filter(tier => tier.width < high.width && tier.height < high.height));
    const tiers: SecureVideoVideoTier[] = [
        { ...high, identifier: 1, quality: CameraVideoQuality.HIGH },
        { ...medium, identifier: 2, quality: CameraVideoQuality.MEDIUM },
        { ...bestFit(family.low), identifier: 3, quality: CameraVideoQuality.LOW },
    ];

    const notImplemented = (operation: string): never => {
        const message = `HomeKit Secure Video 3 ${operation} is not implemented yet.`;
        console.log(message);
        throw new Error(message);
    };

    const motionService = accessory.addService(Service.MotionSensor, 'Motion Sensor');
    motionService.setCharacteristic(Characteristic.MotionDetected, false);

    const rtpDelegate = createRtpDelegate(tiers);
    const webrtcDelegate = createWebRTCDelegate?.(tiers);
    const accessoryInfo = accessory.getService(Service.AccessoryInformation);
    const userAgentField = (characteristic: Parameters<Service['getCharacteristic']>[0]) => {
        const value = accessoryInfo?.getCharacteristic(characteristic).value;
        return String(value ?? 'Unknown')
            .replace(/[^\x20-\x7e]/g, ' ')
            .replace(/[:;()]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim() || 'Unknown';
    };
    const userAgent = `HKSV/3.0 Scrypted-HomeKit-1.0 (${userAgentField(Characteristic.Manufacturer)}; ${userAgentField(Characteristic.Model)}; ${userAgentField(Characteristic.FirmwareRevision)})`;
    const controller = new SecureVideoController({
        additionalSensors: packageCamera && [{
            sensor: {
                uuid: uuid.generate(`${accessory.UUID}:package:${packageCamera.id}`),
                intent: CameraSensorIntent.PACKAGE,
                width: packageCamera.tiers[0].width,
                height: packageCamera.tiers[0].height,
            },
            video: { codec: StreamTierVideoCodec.H265, payloadType: 99, tiers: packageCamera.tiers },
            rtp: { delegate: packageCamera.rtpDelegate },
            webrtc: { delegate: packageCamera.webrtcDelegate, maxSessions: 16 },
            recording: { delegate: packageCamera.recordingDelegate },
            ingest: secureVideoCmafEnabled ? { delegate: packageCamera.cmafDelegate } : undefined,
            snapshot: wrapSnapshot(packageCamera.snapshot, packageCamera.tiers[0]),
        }],
        sensor: {
            uuid: uuid.generate(`${accessory.UUID}:sensor`),
            width,
            height,
        },
        video: {
            codec: StreamTierVideoCodec.H265,
            payloadType: 99,
            tiers,
        },
        audio: {
            payloadType: 110,
            twoWayAudio: true,
            tier: {
                identifier: 1,
                targetAverageBitrate: 24000,
                sampleRate: StreamTierAudioSampleRate.KHZ_48,
                bitDepth: StreamTierAudioBitDepth.BITS_16,
                packetTime: 20,
                channels: 1,
            },
        },
        rtp: {
            delegate: rtpDelegate,
        },
        webrtc: {
            maxSessions: 16,
            delegate: webrtcDelegate || {
                async handleSolicitOffer() {
                    return notImplemented('WebRTC streaming');
                },
                async handleProvideAnswer() {
                    return notImplemented('WebRTC streaming');
                },
                async handleReoffer() {
                    return notImplemented('WebRTC renegotiation');
                },
                async handleUpdateSession() {
                    return notImplemented('SFrame key updates');
                },
                async handleEndSession() { },
            },
        },
        // Retain the legacy recording advertisement while the HSV3 HDS media
        // pipeline requests native HEVC/AAC. CMAF direct upload is separate.
        recording: {
            options: {
                prebufferLength: 8000,
                mediaContainerConfiguration: [{ type: MediaContainerType.FRAGMENTED_MP4, fragmentLength: 4000 }],
                video: {
                    type: VideoCodecType.H264,
                    parameters: {
                        levels: [H264Level.LEVEL3_1, H264Level.LEVEL3_2, H264Level.LEVEL4_0],
                        profiles: [H264Profile.MAIN],
                    },
                    resolutions: [[1280, 720, 30], [1920, 1080, 30]],
                },
                audio: {
                    codecs: [{
                        type: AudioRecordingCodecType.AAC_LC,
                        bitrateMode: AudioBitrate.VARIABLE,
                        samplerate: AudioRecordingSamplerate.KHZ_32,
                        audioChannels: 1,
                    }],
                },
            },
            delegate: recordingDelegate,
        },
        ingest: secureVideoCmafEnabled ? {
            delegate: cmafDelegate,
            userAgent,
        } : undefined,
        motionService,
        snapshot: wrapSnapshot(snapshot, tiers[0]),
    });
    const lenses = [{ controller, rtpDelegate, webrtcDelegate }];
    if (packageCamera)
        lenses.push({ controller: controller.additionalSensors[0], rtpDelegate: packageCamera.rtpDelegate, webrtcDelegate: packageCamera.webrtcDelegate });
    for (const { controller, webrtcDelegate } of lenses) {
        if (webrtcDelegate)
            webrtcDelegate.onSessionEnded = id => controller.endWebRTCSession(id);
    }
    // Stop live media immediately when the controller's privacy/streaming gates close.
    const watchStreaming = ({ controller, rtpDelegate }: typeof lenses[number]) => {
        controller.multiTierStreamManagementService.getCharacteristic(Characteristic.StatusActive)
            .on('change', change => { if (!change.newValue) rtpDelegate.stopAll(); });
        const checkWebRTCStreaming = () => {
            if (!controller.streamingAllowed(controller.webrtcStreamManagementService)) {
                for (const id of controller.activeWebRTCSessions)
                    controller.endWebRTCSession(id).catch(() => console.log('HSV3 WebRTC cleanup failed'));
            }
        };
        controller.webrtcStreamManagementService.getCharacteristic(Characteristic.StreamingEnabled)
            .on('change', checkWebRTCStreaming);
        for (const characteristic of [Characteristic.HomeKitCameraActive, Characteristic.StreamingEnabled, Characteristic.ManuallyDisabled]) {
            if (controller.globalOperatingModeService?.testCharacteristic(characteristic))
                controller.globalOperatingModeService.getCharacteristic(characteristic).on('change', checkWebRTCStreaming);
        }
    };
    const configureServices = controller.configureServices.bind(controller);
    controller.configureServices = () => {
        configureServices();
        lenses.forEach(watchStreaming);
    };
    const remove = controller.handleControllerRemoved.bind(controller);
    controller.handleControllerRemoved = () => {
        for (const { rtpDelegate, webrtcDelegate } of lenses) {
            rtpDelegate.stopAll();
            webrtcDelegate?.stopAll();
        }
        remove();
    };
    return controller;
}
