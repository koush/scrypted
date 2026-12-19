// Run with: node --experimental-strip-types --test test/hevc-stream-metadata.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getHevcSpsResolution } from '../src/hevc-sps.ts';
import { getObservedVideoPeakBitrate } from '../src/video-bitrate.ts';

test('HEVC SPS reports display dimensions, including a conformance window', () => {
    const low = Buffer.from('QgEBAWAAAAMAkAAAAwAAAwBaoAaiAeFllZpJMrwFoCAAAAMAIAAAAwKB', 'base64');
    const cropped = Buffer.from('QgEBAWAAAAMAkAAAAwAAAwBaoAaiAeHVZZWaSTK8BaAgAAADACAAAAMCgQ==', 'base64');
    assert.deepEqual(getHevcSpsResolution(low), { width: 848, height: 480 });
    assert.deepEqual(getHevcSpsResolution(cropped), { width: 846, height: 478 });
    assert.equal(getHevcSpsResolution(low.subarray(0, 10)), undefined);
    assert.equal(getHevcSpsResolution(Buffer.from([0x40, 0x01])), undefined);
});

test('a rolling one-second peak counts video bursts and excludes audio', () => {
    const chunk = (time: number, type: string, size: number) => ({
        time, type, chunks: [Buffer.alloc(4), Buffer.alloc(size)],
    });
    const chunks = [
        chunk(0, 'h265', 500),
        chunk(950, 'h265', 40000),
        chunk(1050, 'h265', 40000),
        chunk(1100, 'opus', 80000),
        chunk(2050, 'h265', 250),
    ];
    assert.equal(getObservedVideoPeakBitrate(chunks, 'h265'), 640000);
    assert.equal(getObservedVideoPeakBitrate(chunks.slice(0, 2), 'h265'), undefined);
    assert.equal(getObservedVideoPeakBitrate(chunks, 'h264'), undefined);
});
