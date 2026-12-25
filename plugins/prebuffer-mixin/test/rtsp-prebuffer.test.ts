// Run with: npx tsx --test test/rtsp-prebuffer.test.ts
import { listenZeroSingleClient } from '@scrypted/common/src/listen-cluster';
import { RtspClient, RtspServer } from '@scrypted/common/src/rtsp-server';
import { addTrackControls } from '@scrypted/common/src/sdp-utils';
import type { WritableDeviceState } from '@scrypted/sdk';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import { type AddressInfo, Server } from 'node:net';
import { test, type TestContext } from 'node:test';

// Supply just the Scrypted host services needed by the real mixin and RTSP parser.
export function getScryptedStatic() {
  return {
    systemManager: {
      getDeviceById: (id: string) => ({ id }),
      listenDevice: () => ({ removeListener() {} }),
    },
    deviceManager: {
      getMixinConsole: () => ({ log() {}, warn: console.warn, error() {} }),
      getMixinStorage: () => ({
        getItem: (key: string) => key === 'rtspParser-main' ? 'Scrypted (TCP)' : null,
        setItem() {}, removeItem() {},
      }),
      onMixinEvent() {},
    },
    mediaManager: { convertMediaObjectToJSON: (input: unknown) => input },
  };
}

function loadPlugin(t: TestContext) {
  // The SDK normally reads this manifest from the plugin bundle during import.
  const read = fs.readFileSync;
  const files = t.mock.method(fs, 'readFileSync', (file, options) =>
    file === '../sdk.json' ? Buffer.from('{}') : read(file, options));
  const previous = process.env.SCRYPTED_SDK_CJS_MODULE;
  process.env.SCRYPTED_SDK_CJS_MODULE = __filename;
  try {
    return require('../src/main') as typeof import('../src/main');
  }
  finally {
    files.mock.restore();
    if (previous === undefined)
      delete process.env.SCRYPTED_SDK_CJS_MODULE;
    else
      process.env.SCRYPTED_SDK_CJS_MODULE = previous;
  }
}

async function createRebroadcast(t: TestContext, idrInterval: number) {
  const { fork } = loadPlugin(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);

  // Only one connection to the camera is possible, even with concurrent viewers.
  const upstream = await listenZeroSingleClient('127.0.0.1');
  t.after(() => upstream.cancel());
  const stream = { id: 'main', container: 'rtsp', video: { codec: 'h264' }, audio: { codec: 'pcm_mulaw' } };
  const timers = t.mock.method(globalThis, 'setTimeout');
  // Bind the external rebroadcast listener to loopback for this test.
  const listen = Server.prototype.listen;
  t.mock.method(Server.prototype, 'listen', function (this: Server) {
    return listen.call(this, 0, '127.0.0.1');
  }, { times: 1 });
  const mixin = await (await fork()).newPrebufferMixin({
    getVideoStreamOptions: async () => [stream],
    getVideoStream: async () => ({ url: upstream.url.replace('tcp:', 'rtsp:') + '/camera', mediaStreamOptions: stream }),
  }, [], {
    id: 'camera',
    mixins: ['@scrypted/prebuffer-mixin'],
    providedInterfaces: [],
    interfaces: [],
  } as WritableDeviceState);
  t.after(async () => {
    mixin.sessions.get(stream.id)?.parserSession?.kill(new Error('killed: test complete'));
    await mixin.release();
    // Cancel the mixin's delayed start and restart timers.
    for (const timer of timers.mock.calls)
      clearTimeout(timer.result);
  });
  if (!mixin.rtspServer.listening)
    await once(mixin.rtspServer, 'listening');
  const { port } = mixin.rtspServer.address() as AddressInfo;
  await mixin.ensurePrebufferSessions();
  const session = mixin.sessions.get(stream.id)!;

  const sdp = addTrackControls('v=0\r\nm=video 0 RTP/AVP 96\r\na=rtpmap:96 H264/90000\r\n'
    + 'm=audio 0 RTP/AVP 0\r\na=rtpmap:0 PCMU/8000\r\n');
  const camera = new RtspServer(await upstream.clientPromise, sdp);
  t.after(() => camera.destroy());
  await camera.handlePlayback();
  const parser = await session.parserSessionPromise;

  async function send(sequence: number, type: 'video' | 'audio' = 'video') {
    const audio = type === 'audio';
    const rtp = Buffer.alloc(13);
    rtp[0] = 0x80;
    rtp[1] = audio ? 0 : 96;
    rtp.writeUInt16BE(sequence, 2);
    rtp[12] = audio ? 0xff : 0x65; // PCMU silence or H.264 IDR
    const parsed = new Promise<void>(resolve => parser.once('rtsp', () => resolve()));
    camera.sendTrack(audio ? 'trackID=1' : 'trackID=0', rtp, false);
    await parsed;
  }

  async function play(url: string, muted = false) {
    const client = new RtspClient(url);
    t.after(() => client.client.destroy());
    await client.options();
    const { body } = await client.describe();
    assert.equal(body.toString().includes('m=audio'), !muted);
    const received: number[] = [];
    const onRtp = (_header: Buffer, rtp: Buffer) => received.push(rtp.readUInt16BE(2));
    await client.setup({ type: 'tcp', path: 'trackID=0', port: 0, onRtp });
    if (!muted)
      await client.setup({ type: 'tcp', path: 'trackID=1', port: 2, onRtp });
    await client.play();
    return async () => {
      // The client consumes all interleaved RTP preceding the TEARDOWN response.
      await client.teardown();
      return received;
    };
  }

  await send(1);
  now += idrInterval;
  await send(2, 'audio');
  await send(3); // Already buffered, but in the same millisecond as PLAY.

  const base = `rtsp://127.0.0.1:${port}/`;
  return { session, play, send, normal: base + session.rtspServerPath, muted: base + session.rtspServerMutedPath };
}

test('prebuffer=0 skips replay only for the requesting RTSP clients', { timeout: 5000 }, async t => {
  const { session, play, send, normal, muted } = await createRebroadcast(t, 3000);
  const live = await play(normal + '?prebuffer=0');
  const liveMuted = await play(muted + '?other=1&prebuffer=0', true);
  const buffered = await play(normal);
  const recording = await session.getVideoStream(true, { route: 'internal', destination: 'remote-recorder', prebuffer: 6000 });
  const recorder = await play(recording.url);

  await send(4, 'audio');
  await send(5);
  assert.deepEqual(await live(), [4, 5]);
  assert.deepEqual(await liveMuted(), [5]);
  assert.deepEqual(await buffered(), [1, 2, 3, 4, 5]);
  assert.deepEqual(await recorder(), [1, 2, 3, 4, 5]);
});

test('omitted or unsupported prebuffer values keep the detected keyframe interval', { timeout: 5000 }, async t => {
  const { play, muted } = await createRebroadcast(t, 5500);
  for (const query of ['', '?prebuffer=', '?prebuffer=invalid', '?prebuffer=1']) {
    const buffered = await play(muted + query, true);
    assert.deepEqual(await buffered(), [1, 3], query);
  }
});
