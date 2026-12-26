import { Deferred } from '@scrypted/common/src/deferred';
import { timeoutPromise } from '@scrypted/common/src/promise-utils';
import type { ChildProcess } from 'child_process';
import type { EventEmitter } from 'events';

// The hostname can arrive before or after the first edge connection. Locally
// managed tunnels have a configured hostname and no Tunnel event emitter.
export async function waitForTunnelReady(
    child: Pick<ChildProcess, 'stdout' | 'stderr'>,
    exited: Promise<void>,
    url: string | Promise<string>,
    tunnel?: EventEmitter,
) {
    // The first connection starts the stability window, even if the URL arrives later.
    const connected = new Deferred<number>();
    const onConnected = () => connected.resolve(performance.now());
    tunnel?.once('connected', onConnected);

    // Also recognize the binary's success message on either stream, including
    // when it spans chunks or the wrapper can't parse the connection metadata.
    const marker = 'Registered tunnel connection';
    const listeners = [child.stdout, child.stderr].map(stream => {
        let tail = '';
        const onData = (chunk: Buffer) => {
            const text = tail + chunk.toString();
            if (text.includes(marker))
                onConnected();
            tail = text.slice(1 - marker.length);
        };
        stream.on('data', onData);
        return () => stream.off('data', onData);
    });

    try {
        const ready = Promise.resolve(url).then(async hostname => {
            if (!hostname)
                throw new Error('cloudflared returned no tunnel URL');
            return { address: hostname, connectedAt: await connected.promise };
        });
        // Bound startup even if cloudflared stays alive without connecting.
        return await timeoutPromise(10 * 60 * 1000, Promise.race([ready, exited]));
    }
    finally {
        tunnel?.off('connected', onConnected);
        for (const remove of listeners)
            remove();
    }
}
