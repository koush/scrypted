// Run with: npx tsx --test test/reopen.test.ts
import type { WritableDeviceState } from '@scrypted/sdk';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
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

for (const refresh of [undefined, false]) {
  test(`an idle stream grants setup time only to active requests (refresh=${refresh})`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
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
    let stopped = false;
    const parser = {
      sdp,
      negotiateMediaStream: () => ({ ...stream }),
      kill: () => { stopped = true; },
    };
    Object.assign(session, {
      parserSession: parser,
      parserSessionPromise: Promise.resolve(parser),
      sdp,
      parsers: { rtsp: { container: 'rtsp' } },
    });

    // Request another URL just before the previous viewer's idle deadline.
    // Leave the socket pending while the deadline passes.
    session.inactivityCheck(session.parserSession, true);
    t.mock.timers.tick(9500);
    await mixin.getVideoStream({ id: stream.id, route: 'internal', refresh });
    t.mock.timers.tick(600);
    const stoppedDuringSetup = stopped;
    // A client that never connects must still let the stream shut down.
    t.mock.timers.tick(9400);
    const stoppedAfterGrace = stopped;
    // Drain the single-client RTSP listener before restoring real timers.
    t.mock.timers.tick(30000);
    await setImmediate();
    assert.equal(stoppedDuringSetup, refresh === false);
    assert.ok(stoppedAfterGrace);
  });
}
