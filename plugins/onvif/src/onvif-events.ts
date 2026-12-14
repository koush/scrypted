import { ObjectsDetected, ScryptedDevice, ScryptedDeviceBase, ScryptedInterface, Setting } from "@scrypted/sdk";
import { OnvifCameraAPI, OnvifEvent } from "./onvif-api";
import { Destroyable } from "../../rtsp/src/rtsp";

const MOTION_DEBOUNCE_MS = 30000;
// doorbell ring (binary state) is reset after this long.
const RING_RESET_MS = 3000;
// ring events closer together than this are one press.
const RING_DEDUPE_MS = 2500;
// once a camera has proven it sends real motion stop events, trust them, and only
// use this as a failsafe in case a stop is ever dropped.
const MOTION_FAILSAFE_MS = 8 * 60 * 60 * 1000;

const LAST_MOTION_START = 'lastMotionStart';
const LAST_MOTION_STOP = 'lastMotionStop';
// last motion stop that arrived more than the debounce period after its start.
// that is proof the camera reports the true end of motion, which the debounce would have cut short.
const LAST_PROVEN_MOTION_STOP = 'lastProvenMotionStop';

function getStorageTime(storage: Storage, key: string) {
    return parseInt(storage.getItem(key)) || 0;
}

function isCameraReportedMotion(storage: Storage) {
    return Date.now() - getStorageTime(storage, LAST_PROVEN_MOTION_STOP) < MOTION_FAILSAFE_MS;
}

function formatStorageTime(storage: Storage, key: string) {
    const time = getStorageTime(storage, key);
    return time ? new Date(time).toLocaleString() : 'Never';
}

export const MOTION_SOURCE_KEY = 'motionSource';
export const MOTION_SOURCE_CAMERA = 'Camera Motion (default)';
export const MOTION_SOURCE_ALARM = 'ONVIF Alarm Profile';
export const ALARM_PROFILES_KEY = 'alarmProfiles';
export const ALARM_PROFILES_DEFAULT = 'MxActivitySensor';
export const ALARM_MOTION_TIMEOUT_KEY = 'alarmMotionTimeout';
export const ALARM_MOTION_TIMEOUT_DEFAULT = 30;

export interface AlarmProfileMotionOptions {
    profiles: string[];
    timeoutMs: number;
}

// returns the alarm profile options when motion should come from ONVIF VideoSource/Alarm
// profile events (such as the MOBOTIX MxActivitySensor AI person detector) instead of
// the camera's plain motion events. returns undefined for the default camera motion.
export function getAlarmProfileMotionOptions(storage: Storage): AlarmProfileMotionOptions {
    if (storage.getItem(MOTION_SOURCE_KEY) !== MOTION_SOURCE_ALARM)
        return;
    const profiles = (storage.getItem(ALARM_PROFILES_KEY) ?? ALARM_PROFILES_DEFAULT)
        .split(',')
        .map(p => p.trim())
        .filter(p => !!p);
    const seconds = parseFloat(storage.getItem(ALARM_MOTION_TIMEOUT_KEY)) || ALARM_MOTION_TIMEOUT_DEFAULT;
    return {
        profiles,
        timeoutMs: Math.max(1, seconds) * 1000,
    };
}

// an alarm profile value may name several profiles at once, such as
// "MxActivitySensor,ObjRec". match if any of them is one of the configured profiles.
export function matchesAlarmProfile(dataValue: any, profiles: string[]) {
    if (typeof dataValue !== 'string')
        return false;
    const wanted = profiles.map(p => p.toLowerCase());
    return dataValue.split(/[\s,]+/)
        .some(token => token && wanted.includes(token.toLowerCase()));
}

export function getMotionSourceSettings(storage: Storage): Setting[] {
    const alarm = storage.getItem(MOTION_SOURCE_KEY) === MOTION_SOURCE_ALARM;
    const ret: Setting[] = [
        {
            subgroup: 'Advanced',
            key: MOTION_SOURCE_KEY,
            title: 'Motion Source',
            description: 'Camera Motion uses the camera\'s ONVIF motion events. ONVIF Alarm Profile ignores those and reports motion only when the camera sends a VideoSource/Alarm event for one of the listed profiles, such as an AI detector.',
            choices: [MOTION_SOURCE_CAMERA, MOTION_SOURCE_ALARM],
            value: alarm ? MOTION_SOURCE_ALARM : MOTION_SOURCE_CAMERA,
        },
    ];
    if (alarm) {
        ret.push(
            {
                subgroup: 'Advanced',
                key: ALARM_PROFILES_KEY,
                title: 'Alarm Profiles',
                description: 'Comma separated VideoSource/Alarm profile values that count as motion.',
                type: 'string',
                placeholder: ALARM_PROFILES_DEFAULT,
                value: storage.getItem(ALARM_PROFILES_KEY) ?? ALARM_PROFILES_DEFAULT,
            },
            {
                subgroup: 'Advanced',
                key: ALARM_MOTION_TIMEOUT_KEY,
                title: 'Motion Timeout (seconds)',
                description: 'How long motion stays detected after the last matching alarm event.',
                type: 'number',
                value: parseFloat(storage.getItem(ALARM_MOTION_TIMEOUT_KEY)) || ALARM_MOTION_TIMEOUT_DEFAULT,
            },
        );
    }
    return ret;
}

export function getMotionMonitorSettings(storage: Storage): Setting[] {
    return [
        {
            subgroup: 'Advanced',
            key: 'motionStartSeen',
            title: 'Last MotionStart seen from camera',
            description: 'The most recent ONVIF motion start event received from the camera. For monitoring only.',
            type: 'string',
            readonly: true,
            value: formatStorageTime(storage, LAST_MOTION_START),
        },
        {
            subgroup: 'Advanced',
            key: 'motionStopSeen',
            title: 'Last MotionStop seen from camera',
            description: 'The most recent ONVIF motion stop event received from the camera. For monitoring only.',
            type: 'string',
            readonly: true,
            value: formatStorageTime(storage, LAST_MOTION_STOP),
        },
        {
            subgroup: 'Advanced',
            key: 'motionMode',
            title: 'Motion Mode',
            description: 'Cameras that do not report motion stop events are debounced. Cameras that are seen reporting them are trusted automatically.',
            type: 'string',
            readonly: true,
            value: isCameraReportedMotion(storage)
                ? 'Camera reported (stop events trusted, 8 hour failsafe)'
                : 'Debounced (30 seconds)',
        },
    ];
}

export async function listenEvents(thisDevice: ScryptedDeviceBase, client: OnvifCameraAPI, motionTimeoutMs = MOTION_DEBOUNCE_MS) {
    let motionTimeout: NodeJS.Timeout;
    let binaryTimeout: NodeJS.Timeout;
    let lastRingAt = 0;
    // when the current motion began (first start since the last stop).
    let motionStartedAt: number;
    let alarmMotionTimeout: NodeJS.Timeout;
    const alarmProfileMotion = getAlarmProfileMotionOptions(thisDevice.storage);

    const triggerMotion = () => {
        thisDevice.motionDetected = true;
        clearTimeout(motionTimeout);
        motionTimeout = setTimeout(() => thisDevice.motionDetected = false, motionTimeoutMs);
    };

    const triggerCameraReportedMotion = () => {
        thisDevice.motionDetected = true;
        clearTimeout(motionTimeout);
        motionTimeout = setTimeout(() => {
            thisDevice.console.warn('motion start received without a motion stop, reverting to debounced motion.');
            thisDevice.storage.removeItem(LAST_PROVEN_MOTION_STOP);
            thisDevice.motionDetected = false;
        }, MOTION_FAILSAFE_MS);
    };

    const onMotionStart = () => {
        const now = Date.now();
        thisDevice.storage.setItem(LAST_MOTION_START, now.toString());
        motionStartedAt ??= now;

        if (isCameraReportedMotion(thisDevice.storage))
            triggerCameraReportedMotion();
        else
            triggerMotion();
    };

    const onMotionStop = () => {
        const now = Date.now();
        thisDevice.storage.setItem(LAST_MOTION_STOP, now.toString());

        // this must be evaluated before checking motionDetected, as the debounce may have
        // already expired if the motion was long. that is exactly the case that proves the
        // camera sends usable motion stop events.
        const proven = motionStartedAt !== undefined && now - motionStartedAt > motionTimeoutMs;
        motionStartedAt = undefined;
        if (proven) {
            if (!isCameraReportedMotion(thisDevice.storage))
                thisDevice.console.log('camera reported a motion stop after a long motion, trusting camera motion events.');
            thisDevice.storage.setItem(LAST_PROVEN_MOTION_STOP, now.toString());
        }

        if (isCameraReportedMotion(thisDevice.storage)) {
            clearTimeout(motionTimeout);
            thisDevice.motionDetected = false;
        }
        else if (thisDevice.motionDetected) {
            // reset the trigger to debounce.
            triggerMotion();
        }
    };

    try {
        await client.supportsEvents();
    }
    catch (e) {
    }
    await client.createSubscription();

    thisDevice.console.log('listening events');
    if (alarmProfileMotion)
        thisDevice.console.log('motion source: ONVIF alarm profiles', alarmProfileMotion.profiles.join(', '), 'timeout', alarmProfileMotion.timeoutMs / 1000, 's');
    const events = client.listenEvents();

    if (alarmProfileMotion) {
        events.on('onvifEvent', (eventTopic: string, dataValue: any) => {
            if (!eventTopic?.includes('VideoSource/Alarm'))
                return;
            if (!matchesAlarmProfile(dataValue, alarmProfileMotion.profiles)) {
                thisDevice.console.log('alarm profile ignored:', dataValue);
                return;
            }
            thisDevice.console.log('alarm profile motion:', dataValue);
            thisDevice.motionDetected = true;
            clearTimeout(alarmMotionTimeout);
            alarmMotionTimeout = setTimeout(() => thisDevice.motionDetected = false, alarmProfileMotion.timeoutMs);
            if (thisDevice.interfaces.includes(ScryptedInterface.ObjectDetector)) {
                const d: ObjectsDetected = {
                    timestamp: Date.now(),
                    detections: [
                        {
                            score: 1,
                            className: 'person',
                        }
                    ]
                };
                thisDevice.onDeviceEvent(ScryptedInterface.ObjectDetector, d);
            }
        });
    }

    events.on('event', (event, className) => {
        if (alarmProfileMotion
            && (event === OnvifEvent.MotionBuggy || event === OnvifEvent.MotionStart || event === OnvifEvent.MotionStop)) {
            // motion comes only from the alarm profile events. keep the monitoring timestamps.
            if (event === OnvifEvent.MotionStart)
                thisDevice.storage.setItem(LAST_MOTION_START, Date.now().toString());
            else if (event === OnvifEvent.MotionStop)
                thisDevice.storage.setItem(LAST_MOTION_STOP, Date.now().toString());
            return;
        }
        if (event === OnvifEvent.MotionBuggy) {
            // some onvif cameras have motion with no associated motion end event.
            triggerMotion();
            return;
        }
        if (event === OnvifEvent.BinaryRingEvent) {
            // a ring is momentary. reset quickly so every press is reported,
            // and if a ring is still active, toggle so the new press is a new event.
            const now = Date.now();
            const duplicate = now - lastRingAt < RING_DEDUPE_MS;
            lastRingAt = now;
            if (duplicate && thisDevice.binaryState) {
                // cameras like the mobotix t26 send several alarm events per press
                // (CameraBellButton, then Ring ~1 s later). treat them as one press.
                clearTimeout(binaryTimeout);
                binaryTimeout = setTimeout(() => thisDevice.binaryState = false, RING_RESET_MS);
                return;
            }
            clearTimeout(binaryTimeout);
            const ring = () => {
                thisDevice.binaryState = true;
                binaryTimeout = setTimeout(() => thisDevice.binaryState = false, RING_RESET_MS);
            };
            if (thisDevice.binaryState) {
                // let the false state propagate before ringing again.
                thisDevice.binaryState = false;
                binaryTimeout = setTimeout(ring, 500);
            }
            else {
                ring();
            }
            return;
        }

        if (event === OnvifEvent.MotionStart) {
            // some onvif cameras (like the reolink doorbell) have very short duration motion
            // events.
            // furthermore, cameras are not guaranteed to send motion stop events.
            // for the sake of providing normalized motion durations through scrypted, debounce the motion,
            // until a camera has proven that its motion stop events can be trusted.
            onMotionStart();
        }
        else if (event === OnvifEvent.MotionStop) {
            onMotionStop();
        }
        else if (event === OnvifEvent.AudioStart)
            thisDevice.audioDetected = true;
        else if (event === OnvifEvent.AudioStop)
            thisDevice.audioDetected = false;
        else if (event === OnvifEvent.BinaryStart)
            thisDevice.binaryState = true;
        else if (event === OnvifEvent.BinaryStop)
            thisDevice.binaryState = false;
        else if (event === OnvifEvent.Detection) {
            const d: ObjectsDetected = {
                timestamp: Date.now(),
                detections: [
                    {
                        score: undefined,
                        className,
                    }
                ]
            }
            thisDevice.onDeviceEvent(ScryptedInterface.ObjectDetector, d);
        }
    });

    const ret = {
        destroy() {
            clearTimeout(binaryTimeout);
            clearTimeout(motionTimeout);
            clearTimeout(alarmMotionTimeout);
            try {
                client.unsubscribe();
            }
            catch (e) {
                console.warn('Error unsubscribing', e);
            }
        },
        on(eventName: string | symbol, listener: (...args: any[]) => void) {
            return events.on(eventName, listener);
        },
        emit(eventName: string | symbol, ...args: any[]) {
            return events.emit(eventName, ...args);
        },
        triggerMotion,
    };

    return ret;
}
