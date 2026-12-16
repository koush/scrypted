// Run with: npx tsx --test test/snapshot.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ResourceRequestReason } from '../src/hap';

Object.assign(globalThis, {
    deviceManager: { getDeviceLogger() {} },
    mediaManager: { convertMediaObjectToBuffer: async (image: Buffer) => image },
    systemManager: { getDeviceByName: () => true },
    endpointManager: {},
    pluginHostAPI: {},
});
const { createSnapshotHandler } = require('../src/types/camera/camera-snapshot') as typeof import('../src/types/camera/camera-snapshot');

function camera() {
    let count = 0;
    let fail = false;
    const device = {
        interfaces: ['Camera'],
        async takePicture({ reason }) {
            if (fail)
                throw new Error('offline');
            return Buffer.from(reason + ++count);
        },
    };
    const handler = createSnapshotHandler(device as any, undefined, { snapshotThrottles: new Map() } as any, { ...console, log() {}, error() {} });
    function request(reason = ResourceRequestReason.PERIODIC, width = 640) {
        return new Promise<string>((resolve, reject) => handler({ reason, width, height: 360 },
            (err, data) => err ? reject(err) : resolve(data.toString())));
    }
    return { request, offline(value: boolean) { fail = value; } };
}

test('overlapping previews share one capture only at matching dimensions', async () => {
    const { request } = camera();
    assert.deepEqual(await Promise.all([request(), request(), request(ResourceRequestReason.PERIODIC, 320)]),
        ['periodic1', 'periodic1', 'periodic2']);
    assert.equal(await request(), 'periodic3');
});

test('events always capture and a following preview can use the fresh event image', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const { request } = camera();
    const preview = request();
    assert.equal(await request(ResourceRequestReason.EVENT), 'event2');
    assert.equal(await preview, 'periodic1');
    assert.equal(await request(), 'event2');
    assert.equal(await request(ResourceRequestReason.EVENT), 'event3');
    t.mock.timers.tick(1001);
    assert.equal(await request(), 'periodic4');
});

test('failed captures do not poison the next preview', async () => {
    const device = camera();
    device.offline(true);
    await assert.rejects(device.request(), /offline/);
    device.offline(false);
    assert.equal(await device.request(), 'periodic1');
});

test('a stalled request cannot block later previews indefinitely', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const device = {
        interfaces: ['Camera'],
        takePicture: t.mock.fn(async () => Buffer.from('new')),
    };
    device.takePicture.mock.mockImplementationOnce(() => new Promise<Buffer>(() => {}));
    const handler = createSnapshotHandler(device as any, undefined, { snapshotThrottles: new Map() } as any, console);
    const request = { width: 640, height: 360, reason: ResourceRequestReason.PERIODIC };
    void handler(request, () => {});
    t.mock.timers.tick(1001);
    const callback = t.mock.fn();
    void handler(request, callback);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(callback.mock.calls[0]?.arguments[1]?.toString(), 'new');
});
