import { DeviceManager, ScryptedNativeId, SystemManager } from '@scrypted/types';
import { Console } from 'console';
import { once } from 'events';
import net from 'net';
import { PassThrough, Readable, Writable } from 'stream';
import { clusterListenZero } from '../cluster/cluster-setup';
import { createAsyncQueue } from '../async-queue';

export interface ConsoleServer {
    pluginConsole: Console;
    writePort: number,
    destroy(): void;
    clear(nativeId: ScryptedNativeId): void;
    read(nativeId: ScryptedNativeId): Buffer;
    readStream(nativeId: ScryptedNativeId, signal: AbortSignal): AsyncGenerator<Buffer>;
}

export interface StdPassThroughs {
    stdout: PassThrough;
    stderr: PassThrough;
    buffers: Buffer[];
}

export function getConsole(hook: (stdout: PassThrough, stderr: PassThrough) => Promise<void>,
    also?: Console, alsoPrefix?: string) {

    const stdout = new PassThrough();
    const stderr = new PassThrough();

    hook(stdout, stderr);

    const ret = new Console(stdout, stderr);

    const methods = [
        'log', 'warn',
        'dir', 'timeLog',
        'trace', 'assert',
        'clear', 'count',
        'countReset', 'group',
        'groupEnd', 'table',
        'debug', 'info',
        'dirxml', 'error',
        'groupCollapsed',
    ];

    const printers = ['log', 'info', 'debug', 'trace', 'warn', 'error'];
    for (const m of methods) {
        const old = (ret as any)[m].bind(ret);
        (ret as any)[m] = (...args: any[]) => {
            // prefer the mixin version for local/remote console dump.
            if (also && alsoPrefix && printers.includes(m)) {
                (also as any)[m](alsoPrefix, ...args);
            }
            else {
                (console as any)[m](...args);
            }
            // call through to old method to ensure it gets written
            // to log buffer.
            old(...args);
        }
    }

    return ret;
}

export function prepareConsoles(getConsoleName: () => string, systemManager: () => SystemManager, deviceManager: () => DeviceManager, getPlugins: () => Promise<any>) {
    const deviceConsoles = new Map<string, Console>();
    function getDeviceConsole(nativeId?: ScryptedNativeId) {
        // the the plugin console is simply the default console
        // and gets read from stderr/stdout.
        if (!nativeId)
            return console;

        let ret = deviceConsoles.get(nativeId);
        if (ret)
            return ret;

        ret = getConsole(async (stdout, stderr) => {
            const connect = async () => {
                const plugins = await getPlugins();
                const [port, host] = await plugins.getRemoteServicePort(getConsoleName(), 'console-writer');
                const socket = net.connect({
                    port,
                    host,
                });
                socket.write(nativeId + '\n');
                const writer = (data: Buffer) => {
                    socket.write(data);
                };
                stdout.on('data', writer);
                stderr.on('data', writer);
                socket.on('error', () => {
                    stdout.removeAllListeners();
                    stderr.removeAllListeners();
                    stdout.pause();
                    stderr.pause();
                    setTimeout(connect, 10000);
                });
            };
            connect();
        }, undefined, undefined);

        deviceConsoles.set(nativeId, ret);
        return ret;
    }

    const mixinConsoles = new Map<ScryptedNativeId, Map<string, Console>>();

    function getMixinConsole(mixinId: string, nativeId: ScryptedNativeId) {
        let nativeIdConsoles = mixinConsoles.get(nativeId);
        if (!nativeIdConsoles) {
            nativeIdConsoles = new Map();
            mixinConsoles.set(nativeId, nativeIdConsoles);
        }

        let ret = nativeIdConsoles.get(mixinId);
        if (ret)
            return ret;

        ret = getConsole(async (stdout, stderr) => {
            if (!mixinId) {
                return;
            }
            const reconnect = () => {
                stdout.removeAllListeners();
                stderr.removeAllListeners();
                stdout.pause();
                stderr.pause();
                setTimeout(tryConnect, 10000);
            };

            const connect = async () => {
                const ds = deviceManager().getDeviceState(nativeId);
                // device deleted
                if (!ds)
                    return;

                const plugins = await getPlugins();
                const mixin = systemManager().getDeviceById(mixinId);
                // mixin deleted
                if (!mixin)
                    return;
                const { pluginId, nativeId: mixinNativeId } = mixin;
                const [port, host] = await plugins.getRemoteServicePort(pluginId, 'console-writer');
                const socket = net.connect({
                    port,
                    host,
                });
                socket.on('error', () => { });
                socket.write(mixinNativeId + '\n');
                const writer = (data: Buffer) => {
                    let str = data.toString().trim();
                    str = str.replaceAll('\n', `\n[${ds.name}]: `);
                    str = `[${ds.name}]: ` + str + '\n';
                    socket.write(str);
                };
                stdout.on('data', writer);
                stderr.on('data', writer);
                socket.on('close', reconnect);
            };

            const tryConnect = async () => {
                try {
                    await connect();
                }
                catch (e) {
                    reconnect();
                }
            }
            tryConnect();
        }, getDeviceConsole(nativeId), `[${systemManager().getDeviceById(mixinId)?.name}]`);

        nativeIdConsoles.set(mixinId, ret);
        return ret;
    }

    return {
        getDeviceConsole,
        getMixinConsole,
    }
}

export async function createConsoleServer(remoteStdout: Readable, remoteStderr: Readable, header: string) {
    const outputs = new Map<ScryptedNativeId, StdPassThroughs>();

    const addHeader = (pts: StdPassThroughs) => {
        pts.buffers.push(Buffer.from(header));
    }

    const getPassthroughs = (nativeId?: ScryptedNativeId) => {
        if (!nativeId)
            nativeId = undefined;
        let pts = outputs.get(nativeId)
        if (!pts) {
            const stdout = new PassThrough();
            const stderr = new PassThrough();

            pts = {
                stdout,
                stderr,
                buffers: [],
            }
            outputs.set(nativeId, pts);
            const ptsRef = pts;

            let writeTimestamp = true;
            let timestampTimer: NodeJS.Timeout;
            stdout.on('close', () => clearTimeout(timestampTimer));
            stderr.on('close', () => clearTimeout(timestampTimer));

            const appendOutput = (data: Buffer) => {
                const { buffers } = ptsRef;

                if (writeTimestamp) {
                    writeTimestamp = false;
                    buffers.push(Buffer.from(`########################\n`));
                    buffers.push(Buffer.from(`${new Date().toLocaleString()}\n`));
                    buffers.push(Buffer.from(`########################\n`));
                    timestampTimer = setTimeout(() => writeTimestamp = true, 5 * 60 * 1000);
                }

                buffers.push(data);
                // when we're over 4000 lines or whatever these buffer are,
                // truncate down to 2000.
                if (buffers.length > 4000)
                    ptsRef.buffers = buffers.slice(buffers.length - 2000);
            };

            stdout.on('data', appendOutput);
            stderr.on('data', appendOutput);

            addHeader(pts);
        }

        return pts;
    }

    let pluginConsole: Console;
    {
        const { stdout, stderr } = getPassthroughs();
        remoteStdout.pipe(stdout);
        remoteStderr.pipe(stderr);
        pluginConsole = new Console(stdout, stderr);
    }

    const sockets = new Set<net.Socket>();

    const { server: writeServer, port: writePort } = await clusterListenZero(async (socket) => {
        sockets.add(socket);
        const [data] = await once(socket, 'data');
        let filterStr: string = data.toString();
        const newline = filterStr.indexOf('\n');
        if (newline !== -1) {
            socket.unshift(Buffer.from(filterStr.substring(newline + 1)));
        }
        filterStr = filterStr.substring(0, newline);

        const filter = filterStr === 'undefined' ? undefined : filterStr;

        const { stdout } = getPassthroughs(filter);
        socket.pipe(stdout, { end: false });

        const cleanup = () => {
            socket.destroy();
            socket.removeAllListeners();
            sockets.delete(socket);
        };

        socket.once('close', cleanup);
        socket.once('error', cleanup);
        socket.once('end', cleanup);
    });

    return {
        clear(nativeId: ScryptedNativeId) {
            if (!nativeId)
                nativeId = undefined;
            const pt = outputs.get(nativeId);
            if (pt) {
                pt.buffers = [];
                addHeader(pt);
            }
        },
        read(nativeId: ScryptedNativeId) {
            if (!nativeId)
                nativeId = undefined;
            const pt = outputs.get(nativeId);
            if (!pt)
                return Buffer.alloc(0);
            return Buffer.concat(pt.buffers);
        },
        readStream(nativeId: ScryptedNativeId, signal: AbortSignal) {
            const q = createAsyncQueue<Buffer>();
            const { buffers, stdout, stderr } = getPassthroughs(nativeId);
            const MAX_BUFFERED_LENGTH = 1024 * 1024;
            let bufferedLength = 0;
            for (const b of buffers) {
                bufferedLength += b.length;
                q.submit(b);
            }
            const cb = (data: Buffer) => {
                bufferedLength += data.length;
                if (bufferedLength >= MAX_BUFFERED_LENGTH) {
                    stdout.removeListener('data', cb);
                    stderr.removeListener('data', cb);
                    q.end(new Error('console read queue exceeded 1MB'));
                    return;
                }
                q.submit(data);
            };
            stdout.on('data', cb);
            stderr.on('data', cb);
            const onAbort = () => q.end(new Error('Aborted'));
            signal.addEventListener('abort', onAbort);
            if (signal.aborted)
                onAbort();
            return (async function* () {
                try {
                    for await (const b of q.queue) {
                        const remaining = q.clear();
                        const data = remaining.length ? Buffer.concat([b, ...remaining]) : b;
                        bufferedLength -= data.length;
                        yield data;
                    }
                }
                finally {
                    stdout.removeListener('data', cb);
                    stderr.removeListener('data', cb);
                }
            })();
        },
        destroy() {
            for (const socket of sockets) {
                socket.destroy();
            }
            sockets.clear();
            outputs.clear();

            try {
                writeServer.close();
            }
            catch (e) {
            }
        },
        pluginConsole,
        writePort,
    } satisfies ConsoleServer;
}

export function pipeWorkerConsole(nativeWorker: { stdout: Readable, stderr: Readable }, useConsole = console) {
    nativeWorker.stdout.on('data', (data) => {
        useConsole.log(data.toString());
    });
    nativeWorker.stderr.on('data', (data) => {
        useConsole.error(data.toString());
    });
}

export async function writeWorkerGenerator(asyncIterator: AsyncGenerator<Buffer>, writable: Writable) {
    try {
        for await (const data of asyncIterator) {
            writable.write(data);
        }
    }
    catch (e) {
    }
}
