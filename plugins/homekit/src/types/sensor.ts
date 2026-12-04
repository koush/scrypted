import { AmbientLightSensor, AudioSensor, BinarySensor, FloodSensor, HumiditySensor, MotionSensor, OccupancySensor, PM10Sensor, PM25Sensor, AirQualitySensor, ScryptedDevice, ScryptedDeviceType, ScryptedInterface, Thermometer, VOCSensor, NOXSensor, AirQuality, EntrySensor, TamperSensor, CO2Sensor, Sensors } from '@scrypted/sdk';
import { addSupportedType, bindCharacteristic, DummyDevice,  } from '../common';
import { Characteristic, Service } from '../hap';
import { makeAccessory } from './common';
import type { HomeKitPlugin } from "../main";
import { setServiceName } from "../service-names";

function airQualityToHomekit(airQuality: AirQuality) {
    switch (airQuality) {
        case AirQuality.Excellent:
            return Characteristic.AirQuality.EXCELLENT;
        case AirQuality.Good:
            return Characteristic.AirQuality.GOOD;
        case AirQuality.Fair:
            return Characteristic.AirQuality.FAIR;
        case AirQuality.Inferior:
            return Characteristic.AirQuality.INFERIOR;
        case AirQuality.Poor:
            return Characteristic.AirQuality.POOR;
    }
    return Characteristic.AirQuality.UNKNOWN;
}

const supportedSensors: string[] = [
    ScryptedInterface.Thermometer,
    ScryptedInterface.BinarySensor,
    ScryptedInterface.OccupancySensor,
    ScryptedInterface.AmbientLightSensor,
    ScryptedInterface.AudioSensor,
    ScryptedInterface.MotionSensor,
    ScryptedInterface.Thermometer,
    ScryptedInterface.HumiditySensor,
    ScryptedInterface.FloodSensor,
    ScryptedInterface.AirQualitySensor,
    ScryptedInterface.PM10Sensor,
    ScryptedInterface.PM25Sensor,
    ScryptedInterface.VOCSensor,
    ScryptedInterface.NOXSensor,
    ScryptedInterface.EntrySensor,
    ScryptedInterface.CO2Sensor,
    ScryptedInterface.Sensors,
];

// standard keys in Sensors.sensors that map to HomeKit services. value is 1 when the alarm is active.
const SmokeSensorKey = 'smoke';
const CarbonMonoxideSensorKey = 'co';
const homekitSensorKeys = [SmokeSensorKey, CarbonMonoxideSensorKey];

addSupportedType({
    type: ScryptedDeviceType.Sensor,
    probe(device: DummyDevice) {
        for (const iface of device.interfaces) {
            if (supportedSensors.includes(iface))
                return true;
        }
        return false;
    },
    getAccessory: async (device: ScryptedDevice & OccupancySensor & AmbientLightSensor & AmbientLightSensor & AudioSensor & BinarySensor & MotionSensor & Thermometer & HumiditySensor & FloodSensor & Sensors & AirQualitySensor & PM10Sensor & PM25Sensor & VOCSensor & NOXSensor & EntrySensor & TamperSensor & CO2Sensor, homekitPlugin: HomeKitPlugin) => {
        // a device that only implements Sensors, with none of the keys HomeKit understands,
        // would otherwise become an empty accessory.
        const supported = device.interfaces.filter(iface => supportedSensors.includes(iface));
        if (supported.length === 1 && supported[0] === ScryptedInterface.Sensors
            && !homekitSensorKeys.some(key => device.sensors?.[key])) {
            homekitPlugin.console.warn(`${device.name} has no sensors supported by HomeKit.`);
            return;
        }

        const accessory = makeAccessory(device, homekitPlugin);

        if (device.interfaces.includes(ScryptedInterface.EntrySensor)) {
            const service = accessory.addService(Service.ContactSensor, device.name);
            setServiceName(service, `${device.name} Contact`);
            bindCharacteristic(device, ScryptedInterface.EntrySensor, service, Characteristic.ContactSensorState,
                () => !!device.entryOpen);
        }
        else if (device.interfaces.includes(ScryptedInterface.BinarySensor)) {
            const service = accessory.addService(Service.ContactSensor, device.name);
            setServiceName(service, `${device.name} Contact`);
            bindCharacteristic(device, ScryptedInterface.BinarySensor, service, Characteristic.ContactSensorState,
                () => !!device.binaryState);
        }

        if (device.interfaces.includes(ScryptedInterface.OccupancySensor)) {
            const service = accessory.addService(Service.OccupancySensor, device.name);
            setServiceName(service, `${device.name} Occupancy`);
            bindCharacteristic(device, ScryptedInterface.OccupancySensor, service, Characteristic.OccupancyDetected,
                () => !!device.occupied);
        }

        if (device.interfaces.includes(ScryptedInterface.AmbientLightSensor)) {
            const service = accessory.addService(Service.LightSensor, device.name);
            setServiceName(service, `${device.name} Light Level`);
            bindCharacteristic(device, ScryptedInterface.AmbientLightSensor, service, Characteristic.CurrentAmbientLightLevel,
                () => device.ambientLight || 0);
        }

        if (device.interfaces.includes(ScryptedInterface.AudioSensor)) {
            const service = accessory.addService(Service.ContactSensor, device.name + ' Alarm Sound', 'AudioSensor');
            setServiceName(service, `${device.name} Alarm Sound`);
            bindCharacteristic(device, ScryptedInterface.AudioSensor, service, Characteristic.ContactSensorState,
                () => !!device.audioDetected);
        }

        if (device.interfaces.includes(ScryptedInterface.MotionSensor)) {
            const service = accessory.addService(Service.MotionSensor, device.name);
            setServiceName(service, `${device.name} Motion`);
            bindCharacteristic(device, ScryptedInterface.MotionSensor, service, Characteristic.MotionDetected,
                () => !!device.motionDetected, true);
        }

        if (device.interfaces.includes(ScryptedInterface.Thermometer)) {
            const service = accessory.addService(Service.TemperatureSensor, device.name);
            setServiceName(service, `${device.name} Temperature`);
            bindCharacteristic(device, ScryptedInterface.Thermometer, service, Characteristic.CurrentTemperature,
                () => device.temperature || 0);
        }

        if (device.interfaces.includes(ScryptedInterface.HumiditySensor)) {
            const service = accessory.addService(Service.HumiditySensor, device.name);
            setServiceName(service, `${device.name} Humidity`);
            bindCharacteristic(device, ScryptedInterface.HumiditySensor, service, Characteristic.CurrentRelativeHumidity,
                () => device.humidity || 0);
        }

        if (device.interfaces.includes(ScryptedInterface.FloodSensor)) {
            const service = accessory.addService(Service.LeakSensor, device.name);
            setServiceName(service, `${device.name} Leak`);
            bindCharacteristic(device, ScryptedInterface.FloodSensor, service, Characteristic.LeakDetected,
                () => !!device.flooded);
        }

        if (device.interfaces.includes(ScryptedInterface.Sensors)) {
            if (device.sensors?.[SmokeSensorKey]) {
                const service = accessory.addService(Service.SmokeSensor, device.name);
                setServiceName(service, `${device.name} Smoke`);
                bindCharacteristic(device, ScryptedInterface.Sensors, service, Characteristic.SmokeDetected,
                    () => !!device.sensors?.[SmokeSensorKey]?.value);
            }

            if (device.sensors?.[CarbonMonoxideSensorKey]) {
                const service = accessory.addService(Service.CarbonMonoxideSensor, device.name);
                setServiceName(service, `${device.name} Carbon Monoxide`);
                bindCharacteristic(device, ScryptedInterface.Sensors, service, Characteristic.CarbonMonoxideDetected,
                    () => !!device.sensors?.[CarbonMonoxideSensorKey]?.value);
            }
        }

        if (device.interfaces.includes(ScryptedInterface.AirQualitySensor)) {
            const service = accessory.addService(Service.AirQualitySensor, device.name);
            setServiceName(service, `${device.name} Air Quality`);
            bindCharacteristic(device, ScryptedInterface.AirQualitySensor, service, Characteristic.AirQuality,
                () => airQualityToHomekit(device.airQuality));
          
            if (device.interfaces.includes(ScryptedInterface.PM10Sensor)) {
                bindCharacteristic(device, ScryptedInterface.PM10Sensor, service, Characteristic.PM10Density,
                    () => device.pm10Density || 0);
            }
            if (device.interfaces.includes(ScryptedInterface.PM25Sensor)) {
                bindCharacteristic(device, ScryptedInterface.PM25Sensor, service, Characteristic.PM2_5Density,
                    () => device.pm25Density || 0);
            }
            if (device.interfaces.includes(ScryptedInterface.VOCSensor)) {
                bindCharacteristic(device, ScryptedInterface.VOCSensor, service, Characteristic.VOCDensity,
                    () => device.vocDensity || 0);
            }
            if (device.interfaces.includes(ScryptedInterface.NOXSensor)) {
                bindCharacteristic(device, ScryptedInterface.NOXSensor, service, Characteristic.NitrogenDioxideDensity,
                    () => device.noxDensity || 0);
            }
        }


        if (device.interfaces.includes(ScryptedInterface.CO2Sensor)) {
            const service = accessory.addService(Service.CarbonDioxideSensor, device.name);
            setServiceName(service, `${device.name} Carbon Dioxide`);
            bindCharacteristic(device, ScryptedInterface.CO2Sensor, service, Characteristic.CarbonDioxideLevel,
                () => device.co2ppm || 0);
            bindCharacteristic(device, ScryptedInterface.CO2Sensor, service, Characteristic.CarbonDioxideDetected,
                () => ((device.co2ppm || 0) > 5000))
        }

        // todo: more sensors.

        const tamperServices: typeof Service[] = [
            Service.ContactSensor,
            Service.AirQualitySensor,
            Service.CarbonDioxideSensor,
            Service.CarbonMonoxideSensor,
            Service.HumiditySensor,
            Service.LeakSensor,
            Service.LightSensor,
            Service.MotionSensor,
            Service.OccupancySensor,
            Service.SecuritySystem,
            Service.SmokeSensor,
            Service.TemperatureSensor,
        ];

        if (device.interfaces.includes(ScryptedInterface.TamperSensor)) {
            for (const service of accessory.services) {
                for (const tamperEligibleService of tamperServices) {
                    if (service instanceof tamperEligibleService) {
                        bindCharacteristic(device, ScryptedInterface.TamperSensor, service, Characteristic.StatusTampered,
                            () => (device.tampered ? 1 : 0));
                    }
                }
            }
        }

        return accessory;
    }
});
