import sdk, { ScryptedDeviceBase, Lock, LockState, HttpRequest, HttpResponse, HttpRequestHandler } from "@scrypted/sdk";
import { BticinoSipCamera } from "./bticino-camera";
import { getWebhookCallback } from "./webhook";

export class BticinoSipLock extends ScryptedDeviceBase implements Lock, HttpRequestHandler {
    private timeout : NodeJS.Timeout

    constructor(public camera: BticinoSipCamera) {
        super( camera.nativeId + "-lock")
    }

    lock(): Promise<void> {
        if( !this.timeout ) {
           this.timeout = setTimeout(() => {
            this.lockState = LockState.Locked
            this.timeout = undefined
           } , 3000);
        } else {
            this.camera.console.log("Still attempting previous locking ...")
        }        
        return
    }

    unlock(): Promise<void> {
        this.lockState = LockState.Unlocked
        this.lock()
        return this.camera.sipUnlock()
    }

    public async onRequest(request: HttpRequest, response: HttpResponse): Promise<void> {
        const callback = getWebhookCallback(request, this.camera.lockWebhookSecret);
        if (callback === 'unlocked') {
            this.lockState = LockState.Unlocked
            response.send('Success', {
                code: 200,
            });
        } else if( callback === 'locked' ) {
            this.lockState = LockState.Locked
            response.send('Success', {
                code: 200,
            });
        } else if (!callback) {
            response.send('Unauthorized', {
                code: 401,
            });
        } else {
            response.send('Unsupported operation', {
                code: 400,
            });
        }
    }    
}