import { timeoutPromise } from '@scrypted/common/src/promise-utils';
import type { RequestMediaStream, Resolution, RTCSignalingChannel } from '@scrypted/sdk';
import sdk, { AudioSensor, Camera, DeviceProvider, Intercom, MotionSensor, OnOff, ScryptedDevice, ScryptedDeviceType, ScryptedInterface, ScryptedMimeTypes, VideoCamera, VideoCameraConfiguration } from '@scrypted/sdk';
import { createCameraStorageSettings, getPackageCamera } from '../camera-mixin';
import { DummyDevice, addSupportedType, bindCharacteristic } from '../common';
import { AudioRecordingCodec, AudioRecordingCodecType, AudioRecordingSamplerate, AudioStreamingCodec, AudioStreamingCodecType, AudioStreamingSamplerate, CameraController, CameraRecordingConfiguration, CameraRecordingDelegate, CameraRecordingOptions, CameraStreamingOptions, Characteristic, CharacteristicEventTypes, H264Level, H264Profile, MediaContainerType, RecordingPacket, SRTPCryptoSuites, SecureVideoController, Service, VideoCodecType, WithUUID } from '../hap';
import type { HomeKitPlugin } from '../main';
import { setServiceName } from '../service-names';
import { createMultiTierRtpDelegate } from './camera/camera-multitier-rtp';
import { MultiLensRecording, packageVideoTiers } from './camera/camera-package';
import { handleFragmentsRequests, iframeIntervalSeconds } from './camera/camera-recording';
import { createCMAFRecordingDelegate } from './camera/camera-cmaf';
import { createSecureVideoController, PackageCamera, secureVideoCmafEnabled } from './camera/camera-secure-video';
import { createSnapshotHandler } from './camera/camera-snapshot';
import { createCameraStreamingDelegate } from './camera/camera-streaming';
import { FORCE_OPUS } from './camera/camera-utils';
import { createHomeKitWebRTCDelegate } from './camera/camera-webrtc';
import { makeAccessory, mergeLockDevices, mergeOnOffDevicesByType } from './common';

const { deviceManager, systemManager } = sdk;

const numberPrebufferSegments = 1;

addSupportedType({
    type: ScryptedDeviceType.Camera,
    probe(device: DummyDevice) {
        return device.interfaces.includes(ScryptedInterface.VideoCamera);
    },
    async getAccessory(device: ScryptedDevice & VideoCamera & VideoCameraConfiguration & Camera & MotionSensor & AudioSensor & Intercom & OnOff & Resolution, homekitPlugin: HomeKitPlugin) {
        const console = deviceManager.getMixinConsole(device.id, undefined);
        const storage = deviceManager.getMixinStorage(device.id, undefined);
        const cameraStorage = createCameraStorageSettings({ storage, onDeviceEvent: undefined });
        const secureVideo3 = cameraStorage.values.secureVideo3;
        const twoWayAudio = device.interfaces?.includes(ScryptedInterface.Intercom);

        const forceOpus = FORCE_OPUS;

        const codecs: AudioStreamingCodec[] = [];
        // homekit seems to prefer AAC_ELD if it is offered.
        // so forcing opus must be done by not offering AAC_ELD.
        const enabledStreamingCodecTypes = [
            AudioStreamingCodecType.OPUS,
        ];
        if (!forceOpus) {
            enabledStreamingCodecTypes.push(AudioStreamingCodecType.AAC_ELD);
        }
        for (const type of enabledStreamingCodecTypes) {
            for (const samplerate of [
                // required by watch
                AudioStreamingSamplerate.KHZ_8,
                // never seen this requested
                AudioStreamingSamplerate.KHZ_16,
                // requested (required?) by ios/mac.
                AudioStreamingSamplerate.KHZ_24
            ]) {
                codecs.push({
                    type,
                    samplerate,
                    // AudioBitrate.VARIABLE
                    bitrate: 0,
                    audioChannels: 1,
                });
                codecs.push({
                    type,
                    samplerate,
                    // AudioBitrate.CONSTANT
                    bitrate: 1,
                    audioChannels: 1,
                });
            }
        }

        const streamingOptions: CameraStreamingOptions = {
            video: {
                codec: {
                    levels: [H264Level.LEVEL3_1, H264Level.LEVEL3_2, H264Level.LEVEL4_0],
                    profiles: [H264Profile.MAIN],
                },

                // HomeKit will request a resolution from this list, but it seems to do it
                // stupidly. For example, local network macOS on a 6k monitor requests the 480p stream?
                // so using the resolution for device fingerprinting can't be trusted.
                resolutions: [
                    // 3840x2160@30 (4k).
                    [3840, 2160, 30],
                    // 3K
                    [2880, 1620, 30],
                    // 2MP
                    [2560, 1440, 30],
                    // 1920x1080@30 (1080p).
                    [1920, 1080, 30],
                    // 1280x720@30 (720p).
                    [1280, 720, 30],
                    [960, 540, 30],
                    [640, 360, 30],
                    // 320x240@15 (Apple Watch).
                    [320, 240, 15],
                ]
            },
            audio: {
                codecs,
                twoWayAudio,
            },
            supportedCryptoSuites: [
                // not supported by ffmpeg
                // SRTPCryptoSuites.AES_CM_256_HMAC_SHA1_80,
                SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80,
                SRTPCryptoSuites.NONE,
            ]
        }

        let recordingDelegate: CameraRecordingDelegate | undefined;
        let recordingOptions: CameraRecordingOptions | undefined;

        const accessory = makeAccessory(device, homekitPlugin);

        const isRecordingEnabled = device.interfaces.includes(ScryptedInterface.MotionSensor);

        let packageCamera: PackageCamera;
        const recordingAudioActive = (): boolean => controller instanceof SecureVideoController && controller.recordingAudioActive;
        function createRecordingDelegate(device: ScryptedDevice & VideoCamera & MotionSensor & AudioSensor, multiLens?: MultiLensRecording): CameraRecordingDelegate {
            let configuration: CameraRecordingConfiguration;
            const streams = new Map<number, AbortController>();
            function openStream(id: number) {
                streams.get(id)?.abort();
                const stream = new AbortController();
                streams.set(id, stream);
                return stream.signal;
            }
            function closeStream(id: number) {
                streams.get(id)?.abort();
                streams.delete(id);
            }
            return {
                updateRecordingConfiguration(newConfiguration: CameraRecordingConfiguration) {
                    configuration = newConfiguration;
                },
                handleRecordingStreamRequest(streamId: number): AsyncGenerator<RecordingPacket> {
                    if (secureVideo3)
                        console.log('HSV3 HDS recording request accepted');
                    const ret = handleFragmentsRequests(streamId, device, configuration, console, homekitPlugin, 
                        openStream(streamId), multiLens);
                    return ret;
                },
                acknowledgeStream: closeStream,
                closeRecordingStream(streamId, reason) {
                    console.log(`motion recording closed ${reason > 0 ? `(error code: ${reason})` : ''}`);
                    closeStream(streamId);
                },
                updateRecordingActive(active) {
                },
            };
        }

        const packageId = storage.getItem('packageCamera');
        if (secureVideo3 && device.type === ScryptedDeviceType.Doorbell && storage.getItem('standalone') !== 'false' && packageId) {
            try {
                const child = getPackageCamera(device.id, packageId);
                if (!child)
                    throw new Error('Invalid package camera');
                const options = await timeoutPromise(5000, child.getVideoStreamOptions());
                const tiers = packageVideoTiers(options.find(option => option?.video?.width && option.video.height)?.video);
                const useDoorbellIntercom = twoWayAudio && !child.interfaces.includes(ScryptedInterface.Intercom);
                const channel: RTCSignalingChannel = !useDoorbellIntercom && child.interfaces.includes(ScryptedInterface.RTCSignalingChannel)
                    ? systemManager.getDeviceById<RTCSignalingChannel>(child.id)
                    : {
                        async startRTCSignalingSession(session) {
                            const stream: RequestMediaStream = options => child.getVideoStream(options);
                            // Keep video on the package lens and return audio on the doorbell.
                            const sourceId = useDoorbellIntercom ? device.id : child.id;
                            const media = await sdk.mediaManager.createMediaObject(stream, ScryptedMimeTypes.RequestMediaStream, { sourceId });
                            const channel = await sdk.mediaManager.convertMediaObject<RTCSignalingChannel>(media, ScryptedMimeTypes.RTCSignalingChannel);
                            return channel.startRTCSignalingSession(session);
                        },
                    };
                const recording = { packageTier: tiers[1], recordingAudioActive };
                packageCamera = {
                    id: child.id,
                    tiers,
                    snapshot: createSnapshotHandler(child, storage, homekitPlugin, console, true),
                    rtpDelegate: createMultiTierRtpDelegate(child, tiers, console, storage, device),
                    webrtcDelegate: createHomeKitWebRTCDelegate(channel, console, tiers[0], true),
                    recordingDelegate: createRecordingDelegate(child, recording),
                    cmafDelegate: createCMAFRecordingDelegate(child, console, recording),
                };
            }
            catch {
                console.warn('Package camera unavailable. Check the selected camera and its stream dimensions, then reload HomeKit.');
            }
        }

        const multiLens = packageCamera && { recordingAudioActive };
        if (isRecordingEnabled || secureVideo3) {
            recordingDelegate = createRecordingDelegate(device, multiLens);

            const recordingCodecs: AudioRecordingCodec[] = [];
            const samplerate: AudioRecordingSamplerate[] = [];
            for (const sr of [
                // i believe more options may be causing issues with recordings
                // (see other half of change).
                // AudioRecordingSamplerate.KHZ_8,
                // AudioRecordingSamplerate.KHZ_16,
                // AudioRecordingSamplerate.KHZ_24,
                AudioRecordingSamplerate.KHZ_32,
                // AudioRecordingSamplerate.KHZ_44_1,
                // AudioRecordingSamplerate.KHZ_48,
            ]) {
                samplerate.push(sr);
            }

            // homekit seems to prefer AAC_ELD if it is offered.
            // so forcing AAC_LC must be done by not offering AAC_ELD.
            const enabledRecordingCodecTypes = [
                AudioRecordingCodecType.AAC_LC,
            ];
            if (!forceOpus) {
                enabledRecordingCodecTypes.push(AudioRecordingCodecType.AAC_ELD);
            }
            for (const type of enabledRecordingCodecTypes) {
                const entry: AudioRecordingCodec = {
                    type,
                    bitrateMode: 0,
                    samplerate,
                    audioChannels: 1,
                }
                recordingCodecs.push(entry);
            }

            // const recordingResolutions = [...nativeResolutions];
            // ensureHasWidthResolution(recordingResolutions, 1280, 720);
            // ensureHasWidthResolution(recordingResolutions, 1920, 1080);

            recordingOptions = {
                prebufferLength: numberPrebufferSegments * iframeIntervalSeconds * 1000,
                mediaContainerConfiguration: [
                    {
                        type: MediaContainerType.FRAGMENTED_MP4,
                        fragmentLength: iframeIntervalSeconds * 1000,
                    }
                ],
                video: {
                    type: VideoCodecType.H264,
                    parameters: {
                        levels: [H264Level.LEVEL3_1, H264Level.LEVEL3_2, H264Level.LEVEL4_0],
                        profiles: [H264Profile.BASELINE, H264Profile.MAIN, H264Profile.HIGH],
                    },
                    resolutions: [
                        [1280, 720, 30],
                        [1920, 1080, 30],
                    ],
                },
                audio: {
                    codecs: recordingCodecs,
                },
            };
        }

        const delegate = createCameraStreamingDelegate(device, console, storage, homekitPlugin);

        const controller = secureVideo3
            ? createSecureVideoController(accessory, delegate.handleSnapshotRequest, console, recordingDelegate,
                createCMAFRecordingDelegate(device, console, multiLens), packageCamera,
                tiers => createMultiTierRtpDelegate(device, tiers, console, storage),
                tiers => createHomeKitWebRTCDelegate(systemManager.getDeviceById<RTCSignalingChannel>(device.id), console, tiers[0]),
                device.resolution, twoWayAudio)
            : new CameraController({
                cameraStreamCount: 8,
                delegate,
                streamingOptions,
                recording: !isRecordingEnabled ? undefined : {
                    options: recordingOptions,
                    delegate: recordingDelegate,
                },
                sensors: {
                    motion: isRecordingEnabled,
                },
            });

        accessory.configureController(controller);

        if (controller instanceof SecureVideoController) {
            console.log('HomeKit Secure Video 3 multi-tier RTP, SFrame WebRTC, and HDS recording enabled.');
            if (secureVideoCmafEnabled)
                console.log('HSV3 CMAF services enabled.');
            // logSecureVideoRequests(accessory, controller, console);
        }

        if (controller.motionService && isRecordingEnabled) {
            const motionDevice = device;
            if (!motionDevice) {
                return;
            }

            const motionDetected = () => !!motionDevice.motionDetected;

            const { motionService } = controller;
            setServiceName(motionService, `${device.name} Motion`);
            bindCharacteristic(motionDevice,
                ScryptedInterface.MotionSensor,
                motionService,
                Characteristic.MotionDetected,
                () => motionDetected(), true)

            const { recordingManagement } = controller;

            const persistBooleanCharacteristic = (service: Service, characteristic: WithUUID<{ new(): Characteristic }>) => {
                const property = `characteristic-v2-${characteristic.UUID}`
                service.getCharacteristic(characteristic)
                    .on(CharacteristicEventTypes.GET, callback => callback(null, storage.getItem(property) === 'true' ? 1 : 0))
                    .removeOnSet()
                    .on(CharacteristicEventTypes.SET, (value, callback) => {
                        callback();
                        storage.setItem(property, (!!value).toString());
                    });
            }

            if (!device.interfaces.includes(ScryptedInterface.OnOff)) {
                persistBooleanCharacteristic(recordingManagement.operatingModeService, Characteristic.CameraOperatingModeIndicator);
            }
            else {
                const indicator = recordingManagement.operatingModeService.getCharacteristic(Characteristic.CameraOperatingModeIndicator);
                const linkStatusIndicator = storage.getItem('statusIndicator') === 'true';
                const property = `characteristic-v2-${Characteristic.CameraOperatingModeIndicator.UUID}`
                bindCharacteristic(device, ScryptedInterface.OnOff, recordingManagement.operatingModeService, Characteristic.CameraOperatingModeIndicator, () => {
                    if (!linkStatusIndicator)
                        return storage.getItem(property) === 'true' ? 1 : 0;

                    return device.on ? 1 : 0;
                });
                indicator.on(CharacteristicEventTypes.SET, (value, callback) => {
                    callback();
                    if (!linkStatusIndicator)
                        return storage.setItem(property, (!!value).toString());

                    if (value)
                        device.turnOn();
                    else
                        device.turnOff();
                });
            }
        }

        // if the camera is a device provider, merge in child devices and 
        // ensure the devices are skipped by the rest of homekit by
        // reporting that they've been merged
        if (device.interfaces.includes(ScryptedInterface.DeviceProvider)) {
            // merge in lights
            mergeOnOffDevicesByType(device as ScryptedDevice as ScryptedDevice & DeviceProvider, accessory, ScryptedDeviceType.Light).devices.forEach(device => {
                homekitPlugin.mergedDevices.add(device.id)
            });

            // merge in sirens
            mergeOnOffDevicesByType(device as ScryptedDevice as ScryptedDevice & DeviceProvider, accessory, ScryptedDeviceType.Siren).devices.forEach(device => {
                homekitPlugin.mergedDevices.add(device.id)
            });

            // merge in locks, such as the door opener of a doorbell
            mergeLockDevices(device as ScryptedDevice as ScryptedDevice & DeviceProvider, accessory).devices.forEach(device => {
                homekitPlugin.mergedDevices.add(device.id)
            });
        }

        return accessory;
    }
});
