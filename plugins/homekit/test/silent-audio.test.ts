// Run with: node --experimental-strip-types --test test/silent-audio.test.ts
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { getSilentAudioInputArguments } from '../src/types/camera/silent-audio.ts';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silent-audio-'));
after(() => fs.rmSync(directory, { recursive: true }));

function fakeFFmpeg(name: string, help: string) {
    const file = path.join(directory, name);
    fs.writeFileSync(file, `#!/bin/sh\necho "${help}"\n`, { mode: 0o755 });
    return file;
}

const current = fakeFFmpeg('ffmpeg-6.1', '-readrate_initial_burst seconds');
const old = fakeFFmpeg('ffmpeg-5.1', '-readrate speed');
const input = ['-stream_loop', '-1', '-i', path.resolve('/volume', 'zip/unzipped/fs/silence.mp4')];

test('silence bursts by the length of the prebuffer and is then paced to real time', async () => {
    assert.deepEqual(await getSilentAudioInputArguments(current, '/volume', 8500),
        ['-readrate', '1', '-readrate_initial_burst', '8.5', ...input]);
});

test('silence is only paced without a prebuffer', async () => {
    for (const prebuffer of [undefined, 0, -1, NaN])
        assert.deepEqual(await getSilentAudioInputArguments(current, '/volume', prebuffer), ['-re', ...input]);
});

test('silence is only paced when ffmpeg is too old or can not be queried', async () => {
    for (const ffmpeg of [old, path.join(directory, 'missing')])
        assert.deepEqual(await getSilentAudioInputArguments(ffmpeg, '/volume', 8500), ['-re', ...input]);
});
