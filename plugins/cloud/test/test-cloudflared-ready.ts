import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { Deferred } from '@scrypted/common/src/deferred';
import { waitForTunnelReady } from '../src/cloudflared-ready';

const url = 'https://example.invalid';

function mockChild() {
    return { stdout: new PassThrough(), stderr: new PassThrough() };
}

function fixture() {
    const child = mockChild();
    const tunnel = new EventEmitter();
    const exit = new Deferred<void>();
    const address = new Deferred<string>();
    const ready = waitForTunnelReady(child, exit.promise, address.promise, tunnel);
    return { child, tunnel, exit, address, ready };
}

test('a configured hostname waits for the first registered connection', async () => {
    const child = mockChild();
    const ready = waitForTunnelReady(child, new Deferred<void>().promise, url);
    child.stderr.emit('data', Buffer.from('INF Unregistered tunnel connection\nINF Registered tunnel con'));
    assert.equal(await Promise.race([ready, setImmediate('pending')]), 'pending');
    child.stderr.emit('data', Buffer.from('nection connIndex=0\n'));
    const result = await ready;
    assert.ok(result);
    assert.equal(result.address, url);
    assert.equal(child.stdout.listenerCount('data'), 0);
    assert.equal(child.stderr.listenerCount('data'), 0);
});

test('a quick tunnel can connect before its URL arrives', async () => {
    const { child, tunnel, address, ready } = fixture();
    const before = performance.now();
    tunnel.emit('connected');
    const after = performance.now();
    assert.equal(await Promise.race([ready, setImmediate('pending')]), 'pending');
    child.stderr.emit('data', Buffer.from('INF Registered tunnel connection connIndex=1\n'));
    address.resolve(url);
    const result = await ready;
    assert.ok(result);
    assert.equal(result.address, url);
    assert.ok(result.connectedAt >= before && result.connectedAt <= after);
});

test('a URL alone is insufficient if the child exits before connecting', async () => {
    const { child, tunnel, address, exit, ready } = fixture();
    address.resolve(url);
    await setImmediate();
    exit.resolve();
    assert.equal(await ready, undefined);
    assert.equal(tunnel.listenerCount('connected'), 0);
    assert.equal(child.stderr.listenerCount('data'), 0);
});

test('an exit before the URL arrives ends the wait even if connected', async () => {
    const { child, exit, ready } = fixture();
    child.stdout.emit('data', Buffer.from('INF Registered tunnel connection connIndex=1\n'));
    exit.resolve();
    assert.equal(await ready, undefined);
});

test('an invalid token configuration fails without waiting for exit', async () => {
    const { address, ready } = fixture();
    address.resolve(undefined);
    await assert.rejects(ready, /no tunnel URL/);
});
