import { DeviceManager, ScryptedNativeId, SystemManager } from '@scrypted/types';
import { Console } from 'console';
import { PassThrough, Readable, Writable } from 'stream';
import { createAsyncQueue } from '../async-queue';

export interface ConsoleServer {
    pluginConsole: Console;
    destroy(): void;
    clear(nativeId: ScryptedNativeId): void;
    read(nativeId: ScryptedNativeId): Buffer;
    readStream(nativeId: ScryptedNativeId, signal: AbortSignal): AsyncGenerator<Buffer>;
    write(nativeId: ScryptedNativeId, data: Buffer): void;
}

export interface StdPassThroughs {
    stdout: PassThrough;
    stderr: PassThrough;
    buffers: Buffer[];
}

interface ConsoleWriteTarget {
    pluginId: string;
    nativeId: ScryptedNativeId;
    name?: string;
}

export function getConsole(getTarget: () => ConsoleWriteTarget | undefined,
    getWriter: (pluginId: string, nativeId: ScryptedNativeId) => Promise<any>,
    also?: Console, alsoPrefix?: string,
    transform?: (data: Buffer, target: ConsoleWriteTarget) => Buffer | undefined) {

    const MAX_BUFFERED_LENGTH = 1024 * 1024;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const queue = createAsyncQueue<Buffer>();
    let queuedLength = 0;
    // resolved on connect, so the name used for prefixing sticks until the next reconnect.
    let target: ConsoleWriteTarget | undefined;

    const submit = (data: Buffer) => {
        if (!target)
            return;
        const transformed = transform ? transform(data, target) : data;
        if (!transformed?.length)
            return;
        if (queuedLength >= MAX_BUFFERED_LENGTH)
            return;
        queuedLength += transformed.length;
        queue.submit(transformed);
    };

    const connect = async () => {
        // the device or mixin may have been deleted.
        stdout.removeListener('data', submit);
        stderr.removeListener('data', submit);
        const newTarget = target = getTarget();
        if (!newTarget)
            return;

        // submit console output into the queue while connecting and writing.
        stdout.on('data', submit);
        stderr.on('data', submit);

        const writer = await getWriter(newTarget.pluginId, newTarget.nativeId);

        while (true) {
            const data = await queue.dequeue();
            // coalesce everything buffered so far into a single write.
            const remaining = queue.clear();
            const batch = remaining.length ? Buffer.concat([data, ...remaining]) : data;
            try {
                await writer(batch);
            }
            finally {
                // the batch is dropped if the write failed. it is not
                // retained across reconnects.
                queuedLength -= batch.length;
            }
        }
    };

    const tryConnect = () => {
        connect().catch(() => {
            // the cluster peer may have died or the host may be restarting.
            setTimeout(tryConnect, 10000);
        });
    };
    tryConnect();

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

export function prepareConsoles(getConsoleName: () => string, systemManager: () => SystemManager, deviceManager: () => DeviceManager, getWriter: (pluginId: string, nativeId: ScryptedNativeId) => Promise<any>) {
    const deviceConsoles = new Map<string, Console>();
    function getDeviceConsole(nativeId?: ScryptedNativeId) {
        // the the plugin console is simply the default console
        // and gets read from stderr/stdout.
        if (!nativeId)
            return console;

        let ret = deviceConsoles.get(nativeId);
        if (ret)
            return ret;

        ret = getConsole(() => ({
            pluginId: getConsoleName(),
            nativeId,
        }), getWriter);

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

        ret = getConsole(() => {
            // device or mixin deleted
            const ds = deviceManager().getDeviceState(nativeId);
            if (!ds)
                return undefined;
            const mixin = systemManager().getDeviceById(mixinId);
            if (!mixin)
                return undefined;
            return {
                pluginId: mixin.pluginId,
                nativeId: mixin.nativeId,
                name: ds.name,
            };
        }, getWriter, getDeviceConsole(nativeId), `[${systemManager().getDeviceById(mixinId)?.name}]`, (data, target) => {
            let str = data.toString().trim();
            str = str.replaceAll('\n', `\n[${target.name}]: `);
            str = `[${target.name}]: ` + str + '\n';
            return Buffer.from(str);
        });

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
    // active readers, ended when the console server is destroyed.
    const readQueues = new Set<{ end(e?: Error): boolean }>();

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
            readQueues.add(q);
            const { buffers, stdout, stderr } = getPassthroughs(nativeId);
            const MAX_BUFFERED_LENGTH = 1024 * 1024;
            // the retained history is not counted against the live queue limit.
            let historyLength = 0;
            for (const b of buffers) {
                historyLength += b.length;
                q.submit(b);
            }
            let bufferedLength = 0;
            const cb = (data: Buffer) => {
                if (bufferedLength >= MAX_BUFFERED_LENGTH) {
                    stdout.removeListener('data', cb);
                    stderr.removeListener('data', cb);
                    q.end(new Error('console read queue exceeded 1MB'));
                    return;
                }
                bufferedLength += data.length;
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
                        // history is delivered first, so subtract it before live data.
                        const historyDelivered = Math.min(historyLength, data.length);
                        historyLength -= historyDelivered;
                        bufferedLength -= data.length - historyDelivered;
                        yield data;
                    }
                }
                finally {
                    readQueues.delete(q);
                    stdout.removeListener('data', cb);
                    stderr.removeListener('data', cb);
                    signal.removeEventListener('abort', onAbort);
                }
            })();
        },
        destroy() {
            for (const q of readQueues)
                q.end(new Error('console server destroyed'));
            readQueues.clear();
            outputs.clear();
        },
        write(nativeId: ScryptedNativeId, data: Buffer) {
            const pt = getPassthroughs(nativeId);
            pt.stdout.write(data);
        },
        pluginConsole,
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
