import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatBaseUrl, formatHttpAddress } from '../src/url.ts';

const ip = '192.0.2.10';

test('defaults to http on port 80', () => {
    for (const port of [undefined, null, ''])
        assert.equal(formatBaseUrl(formatHttpAddress(ip, port, false), false), `http://${ip}:80`);
});

test('defaults to port 443 with https', () => {
    for (const port of [undefined, null, ''])
        assert.equal(formatBaseUrl(formatHttpAddress(ip, port, true), true), `https://${ip}:443`);
});

test('respects the port override with either protocol', () => {
    assert.equal(formatBaseUrl(formatHttpAddress(ip, '8080', false), false), `http://${ip}:8080`);
    assert.equal(formatBaseUrl(formatHttpAddress(ip, '8443', true), true), `https://${ip}:8443`);
});

test('builds a url without a port', () => {
    assert.equal(formatBaseUrl(ip, false), `http://${ip}`);
});
