// Run with: node --experimental-strip-types --test test/available-port.test.ts
import assert from 'node:assert/strict';
import { once } from 'node:events';
import net from 'node:net';
import { test } from 'node:test';
import { getAvailablePort } from '../src/available-port.ts';

async function listen(port: number, host: string) {
    const server = net.createServer();
    server.listen(port, host);
    await once(server, 'listening');
    return server;
}

async function close(server: net.Server) {
    server.close();
    await once(server, 'close');
}

function createConsole() {
    const warnings: string[] = [];
    return { warnings, console: { warn: (message: string) => warnings.push(message) } as unknown as Console };
}

test('a port that is in use falls back to a port that can be bound', async () => {
    const holder = await listen(0, '0.0.0.0');
    const { port } = holder.address() as net.AddressInfo;
    const { console, warnings } = createConsole();
    try {
        const available = await getAvailablePort(port, console);
        assert.notEqual(available, port);
        await close(await listen(available, '0.0.0.0'));
        assert.equal(warnings.length, 1);
        assert.ok(warnings[0].includes(port.toString()));
    }
    finally {
        await close(holder);
    }
});

test('a free port is kept and released for HAP to bind', async () => {
    const holder = await listen(0, '0.0.0.0');
    const { port } = holder.address() as net.AddressInfo;
    await close(holder);
    const { console, warnings } = createConsole();
    assert.equal(await getAvailablePort(port, console), port);
    await close(await listen(port, '0.0.0.0'));
    assert.equal(warnings.length, 0);
});
