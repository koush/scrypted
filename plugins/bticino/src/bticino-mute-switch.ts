import { ScryptedDeviceBase, OnOff } from "@scrypted/sdk";
import { BticinoSipCamera } from "./bticino-camera";

export class BticinoMuteSwitch extends ScryptedDeviceBase implements OnOff {
    private timeout : NodeJS.Timeout

    constructor(private camera: BticinoSipCamera) {
        super( camera.nativeId + "-mute-switch");
        this.on = false;
        this.timeout = setTimeout( () => this.syncStatus() , 5000 )
    }

    turnOff(): Promise<void> {
        this.on = false
        return this.camera.muteRinger(false)
    }

    turnOn(): Promise<void> {
        this.on = true
        return this.camera.muteRinger(true)
    }

    syncStatus() {
        this.camera.muteStatus().then( (value) => {
            this.on = value["status"]
        }  ).catch( (e) => { this.camera.console.error(e) } ).finally( () => {
            this.timeout = setTimeout( () => this.syncStatus() , 60000 )
        } )
    }

    cancelTimer() {
        if( this.timeout ) {
            clearTimeout(this.timeout)
        }
    }
}