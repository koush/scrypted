// Run with: npx tsx --test test/reopen.test.ts
import type { FFmpegInput, WritableDeviceState } from '@scrypted/sdk';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';

// Run the mixin in process with an on-demand camera and no Scrypted server.
export function getScryptedStatic() {
  return {
    log: { a() {} },
    systemManager: {
      getDeviceById: (id: string) => ({ id }),
      listenDevice: () => ({ removeListener() {} }),
    },
    deviceManager: {
      getMixinConsole: () => console,
      getMixinStorage: () => ({ getItem: () => null, setItem() {} }),
      onMixinEvent() {},
    },
    mediaManager: { createFFmpegMediaObject: (input: unknown) => input },
  };
}

process.env.SCRYPTED_SDK_CJS_MODULE = __filename;
const { fork } = require('../src/main') as typeof import('../src/main');

const { createRtspParser } = require('@scrypted/common/src/rtp-codec') as typeof import('@scrypted/common/src/rtp-codec');
const { RtspClient } = require('@scrypted/common/src/rtsp-server') as typeof import('@scrypted/common/src/rtsp-server');
const { readLength } = require('@scrypted/common/src/read-stream') as typeof import('@scrypted/common/src/read-stream');

async function createCamera(t: TestContext) {
  const stream = { id: 'main', name: 'Main', source: 'cloud', video: { codec: 'h264' } };
  const mixin = await (await fork()).newPrebufferMixin({
    getVideoStreamOptions: async () => [stream],
  }, [], {
    id: 'camera',
    mixins: ['@scrypted/prebuffer-mixin'],
    providedInterfaces: [],
    interfaces: [],
  } as WritableDeviceState);
  t.after(() => mixin.release());
  await once(mixin.rtspServer, 'listening');
  await mixin.ensurePrebufferSessions();
  const session = mixin.sessions.get(stream.id)!;
  const sdp = Promise.resolve('v=0\r\nm=video 0 RTP/AVP 96\r\na=rtpmap:96 H264/90000\r\n');
  const parser = Object.assign(new EventEmitter(), {
    sdp,
    isActive: true,
    negotiateMediaStream: () => ({ ...stream }),
    kill() {
      this.isActive = false;
      this.emit('killed');
    },
  });
  Object.assign(session, {
    parserSession: parser,
    parserSessionPromise: Promise.resolve(parser),
    sdp,
    parsers: { rtsp: createRtspParser() },
  });
  return { mixin, stream, session, parser };
}

for (const refresh of [undefined, false]) {
  test(`an idle stream grants setup time only to active requests (refresh=${refresh})`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { mixin, stream, session, parser } = await createCamera(t);

    // Request another URL just before the previous viewer's idle deadline.
    // Leave the socket pending while the deadline passes.
    session.inactivityCheck(session.parserSession, true);
    t.mock.timers.tick(9500);
    await mixin.getVideoStream({ id: stream.id, route: 'internal', refresh });
    t.mock.timers.tick(600);
    const stoppedDuringSetup = !parser.isActive;
    // A client that never connects must still let the stream shut down.
    t.mock.timers.tick(9400);
    const stoppedAfterGrace = !parser.isActive;
    // Drain the single-client RTSP listener before restoring real timers.
    t.mock.timers.tick(30000);
    await setImmediate();
    assert.equal(stoppedDuringSetup, refresh === false);
    assert.ok(stoppedAfterGrace);
  });
}

function packet(sequence: number, age: number, ...payload: number[]) {
  const rtp = Buffer.from([0x80, 96, 0, sequence, 0, 0, 0, 0, 0, 0, 0, 1, ...payload]);
  rtp.writeUInt32BE((10000 - age) * 90, 4);
  return { type: 'h264', time: Date.now() - age, chunks: [Buffer.from([36, 0, 0, rtp.length]), rtp] };
}

const homekit = { destinationType: '@scrypted/homekit' };
for (const { name, options, start, missingPps } of [
  { name: 'HomeKit live', options: homekit, start: 5 },
  { name: 'HomeKit live without a new PPS', options: homekit, start: 1, missingPps: true },
  { name: 'explicit HomeKit pre-roll', options: { ...homekit, prebuffer: 4000 }, start: 1 },
  { name: 'other live clients', options: {}, start: 1 },
]) {
  test(name + ' receives the expected H.264 sequence over RTSP', { timeout: 5000 }, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { mixin, stream, session } = await createCamera(t);
    // Variable IDR spacing leaves two starts in the default prebuffer window.
    const packets = [
      packet(0, 7000, 0x65),
      packet(1, 2000, 0x67),
      packet(2, 2000, 0x68),
      packet(3, 2000, 0x65),
      packet(4, 1000, 0x41),
      missingPps ? packet(5, 300, 0x67) : packet(5, 300, 0x78, 0, 1, 0x67, 0, 1, 0x68), // STAP-A with SPS and PPS
      packet(6, 300, 0x7c, 0x85), // FU-A IDR start
      packet(7, 300, 0x7c, 0x45), // FU-A IDR end
      packet(8, 100, 0x41),
    ];
    session.rtspPrebuffer.push(...packets);
    const input = await mixin.getVideoStream({ id: stream.id, route: 'internal', ...options });
    const client = new RtspClient((input as unknown as FFmpegInput).url);
    t.after(() => client.client.destroy());
    await client.describe();
    await client.setup({ type: 'tcp', path: 'trackID=0', port: 0, onRtp() {} });
    await client.play();
    const received: Buffer[] = [];
    while (received.length < packets.length) {
      const header = await readLength(client.client, 4);
      const payload = await readLength(client.client, header.readUInt16BE(2));
      received.push(payload);
      if (payload.readUInt16BE(2) === 8)
        break;
    }
    assert.deepEqual(received, packets.slice(start).map(packet => packet.chunks[1]));
    await client.teardown();
  });
}
