// Run with: npx tsx --test test/video-rtcp.test.ts
import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { test, type TestContext } from 'node:test';
import { prepareVideoRtcp } from '../src/types/camera/camera-streaming-session';

const address = '127.0.0.1';
// Empty receiver report with an SRTCP index and authentication tag.
const report = Buffer.from('80c90001000000018000000100000000000000000000', 'hex');

function prepare(t: TestContext) {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const socket = createSocket('udp4');
    t.after(() => socket.close());
    const warn = t.mock.fn();
    const start = prepareVideoRtcp(socket, address, { ...console, warn });
    return { socket, start, warn };
}

test('a recent video report between prepare and start needs no second packet', async t => {
    const { socket, start, warn } = prepare(t);
    socket.emit('message', report, { address });
    t.mock.timers.tick(250);
    const ready = start(true);
    t.mock.timers.tick(1000);
    await ready;
    assert.equal(warn.mock.callCount(), 0);
    assert.equal(socket.listenerCount('message'), 0);
});

test('stale, unrelated and truncated reports leave the normal wait in place', async t => {
    const { socket, start, warn } = prepare(t);
    socket.emit('message', report, { address });
    t.mock.timers.tick(1001);
    socket.emit('message', report, { address: '127.0.0.2' });
    socket.emit('message', report.subarray(0, 4), { address });
    socket.emit('message', Buffer.alloc(22), { address });
    const ready = start(true);
    assert.ok(ready);
    socket.emit('message', report, { address });
    await ready;
    assert.equal(warn.mock.callCount(), 0);
    assert.equal(socket.listenerCount('message'), 0);
});

test('sessions without a report still time out after one second', async t => {
    const { start, warn } = prepare(t);
    const ready = start(true);
    t.mock.timers.tick(1000);
    await ready;
    assert.equal(warn.mock.callCount(), 1);
});

test('sessions that skip the wait stop observing reports at start', t => {
    const { socket, start } = prepare(t);
    assert.equal(start(false), undefined);
    assert.equal(socket.listenerCount('message'), 0);
});
