const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const { test } = require('node:test');
const sdkRequire = createRequire(require.resolve('@scrypted/sdk'));
const ts = sdkRequire('typescript');
const { outputText } = ts.transpileModule(readFileSync(resolve(__dirname, '../src/main.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021, esModuleInterop: true },
});

async function harness() {
    const events = [];
    class ScryptedDeviceBase {
        constructor(nativeId) {
            this.nativeId = nativeId;
            this.storage = { getItem: key => key === 'token' ? '{}' : null, setItem() { } };
            this.console = { log() { }, error() { } };
            this.log = { a() { } };
        }
        onDeviceEvent(eventInterface, eventData) {
            events.push({ nativeId: this.nativeId, eventInterface, eventData });
        }
    }
    const interfaces = new Proxy({}, { get: (_, name) => name });
    const dependencies = {
        '@scrypted/sdk': {
            __esModule: true,
            default: { deviceManager: { async onDevicesChanged() { } } },
            ScryptedDeviceBase,
            ScryptedDeviceType: interfaces,
            ScryptedInterface: interfaces,
            TemperatureUnit: {},
            ThermostatMode: {},
        },
        '@scrypted/common/src/rtc-signaling': {},
        '@scrypted/common/src/sleep': {},
        axios: async () => ({
            headers: {},
            data: { devices: [{ name: 'enterprises/project/devices/doorbell', type: 'sdm.devices.types.DOORBELL', traits: {} }] },
        }),
        'client-oauth2': class {
            createToken() {
                return { expiresIn() { }, expired: () => false };
            }
        },
        crypto: require('node:crypto'),
        fs: { readFileSync: () => '' },
        'lodash/throttle': fn => fn,
        querystring: require('node:querystring'),
        url: require('node:url'),
    };
    const module = { exports: {} };
    new Function('require', 'module', 'exports', outputText)(name => {
        if (Object.hasOwn(dependencies, name)) return dependencies[name];
        throw new Error(`Unexpected test dependency: ${name}`);
    }, module, module.exports);
    const provider = module.exports.default;
    await provider.startup;

    const publish = async sdmEvents => {
        const payload = { resourceUpdate: { name: 'enterprises/project/devices/doorbell', events: sdmEvents } };
        const body = JSON.stringify({ message: { data: Buffer.from(JSON.stringify(payload)).toString('base64') } });
        await provider.onRequest({ body }, { send() { } });
    };
    return { events, publish };
}

test('a person event is published as an ObjectDetector event on the camera', async t => {
    const h = await harness();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    await h.publish({ 'sdm.devices.events.CameraPerson.Person': { eventId: 'event' } });

    assert.equal(h.events.length, 1);
    const [{ nativeId, eventInterface, eventData }] = h.events;
    assert.equal(nativeId, 'doorbell');
    assert.equal(eventInterface, 'ObjectDetector');
    assert.deepEqual(eventData.detections, [{ className: 'person' }]);
    assert.equal(typeof eventData.timestamp, 'number');
});

test('a motion event does not publish an object detection', async t => {
    const h = await harness();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    await h.publish({ 'sdm.devices.events.CameraMotion.Motion': { eventId: 'event' } });

    assert.deepEqual(h.events, []);
});
