// Run with: NODE_PATH=./node_modules npx tsx --test test/stream-options.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ReolinkCamera } from '../src/main';

// Keep the RTSP provider's stream selection and timeout, without starting device polling.
function fixture() {
    let calls = 0;
    let codec = 'h265';
    const camera = Object.create(ReolinkCamera.prototype);
    const client = {
        async getDeviceInfo() {
            calls++;
            return { model: 'Camera' };
        },
        async getEncoderConfiguration() {
            calls++;
            if (!codec)
                throw new Error('unavailable');
            return { mainStream: { width: 1920, height: 1080, vType: codec } };
        },
    };
    Object.assign(camera, {
        _console: { error() {}, warn() {} },
        storageSettings: { values: {}, keys: { doorbell: true }, putSetting() {} },
        getRtspAddress: () => 'camera.test',
        getRtmpAddress: () => 'camera.test',
        getRtspChannel: () => 0,
        getClient: () => camera.client ??= { ...client },
        updateDevice() {},
        updateDeviceInfo() {},
    });
    async function main() {
        return (await camera.getVideoStreamOptions()).find(stream => stream.id.endsWith('_main'));
    }
    return { camera, main, calls: () => calls, codec: (value: string) => codec = value };
}

test('repeated stream selection avoids a second probe and rebuilds the options', async () => {
    const f = fixture();
    const first = await f.main();
    first.video.width = 1;
    f.codec('');
    const next = await f.main();
    assert.equal(next.id, 'h265Preview_01_main');
    assert.equal(next.video.width, 1920);
    assert.equal(f.calls(), 2);
});

test('settings changes and expiry recheck the encoder and failed lookups are retried', async t => {
    t.mock.timers.enable({ apis: ['Date'] });
    const f = fixture();
    f.codec('');
    assert.equal((await f.main()).video.codec, 'h264');
    f.codec('h265');
    assert.equal((await f.main()).video.codec, 'h265');
    f.codec('h264');
    await f.camera.putSetting('doorbell', true);
    assert.equal((await f.main()).video.codec, 'h264');
    f.codec('h265');
    t.mock.timers.tick(30001);
    assert.equal((await f.main()).video.codec, 'h265');
});
