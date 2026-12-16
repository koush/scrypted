import sdk, { AudioSensor, Camera, Intercom, Logger, MotionSensor, ScryptedDevice, ScryptedInterface, VideoCamera } from "@scrypted/sdk";
import { ResourceRequestReason, SnapshotRequest, SnapshotRequestCallback } from "../../hap";
import type { HomeKitPlugin } from "../../main";

const { systemManager, mediaManager } = sdk;

function recommendSnapshotPlugin(console: Console, log: Logger, message: string) {
    if (systemManager.getDeviceByName('@scrypted/snapshot'))
        return;
    console.log(message);
    log.a(message);
}

export function createSnapshotHandler(device: ScryptedDevice & VideoCamera & Camera & MotionSensor & AudioSensor & Intercom, storage: Storage, homekitPlugin: HomeKitPlugin, console: Console) {
    const takePicture = async (request: SnapshotRequest) => {
        if (!device.interfaces.includes(ScryptedInterface.Camera))
            throw new Error('Camera does not provide native snapshots. Please install the Snapshot Plugin.');

        const media = await device.takePicture({
            reason: request.reason === ResourceRequestReason.EVENT ? 'event' : 'periodic',
            picture: {
                width: request.width,
                height: request.height,
            },
        })
        return await mediaManager.convertMediaObjectToBuffer(media, 'image/jpeg');
    }

    homekitPlugin.snapshotThrottles.set(device.id, takePicture);

    // A periodic refresh can arrive while Home is still requesting the event image.
    // Keep at most one capture per camera and never serve a cached image to an event.
    let latest: { width: number, height: number, image: Promise<Buffer> };

    async function handleSnapshotRequest(request: SnapshotRequest, callback: SnapshotRequestCallback) {
        try {
            const { width, height, reason } = request;
            if (reason === ResourceRequestReason.PERIODIC && latest?.width === width && latest.height === height) {
                callback(null, await latest.image);
                return;
            }

            const capture = { width, height, image: takePicture(request) };
            latest = capture;
            const clear = () => {
                if (latest === capture)
                    latest = undefined;
            };
            setTimeout(clear, 1000).unref();
            if (reason === ResourceRequestReason.EVENT) {
                console.log('snapshot requested for reason:', reason);
                capture.image.catch(clear);
            }
            else {
                capture.image.then(clear, clear);
            }
            callback(null, await capture.image);
        }
        catch (e) {
            console.error('snapshot error', e);
            recommendSnapshotPlugin(console, homekitPlugin.log, `${device.name} encountered an error while retrieving a new snapshot. Consider installing the Snapshot Plugin to show the most recent snapshot. origin:/#/component/plugin/install/@scrypted/snapshot}`);
            callback(e);
        }
    }

    return handleSnapshotRequest;
}
