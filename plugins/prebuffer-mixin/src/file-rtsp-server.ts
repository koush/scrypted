import { Deferred } from "@scrypted/common/src/deferred";
import { Headers, RtspServer } from "@scrypted/common/src/rtsp-server";
import fs from 'fs';
import path from 'path';
import { Duplex } from "stream";

const highWaterMark = 1024 * 1024;
const bufferOverflow = 100 * 1024 * 1024;
const maxCorkedBytes = 2 * 1024 * 1024;

// non standard extension that dumps the rtp payload to a file.
export class FileRtspServer extends RtspServer {
    writeStream: fs.WriteStream;
    segmentBytesWritten = 0;
    writeConsole: Console;
    corkedBytes = 0;

    constructor(client: Duplex, sdp?: string, checkRequest?: (method: string, url: string, headers: Headers, rawMessage: string[]) => Promise<boolean>) {
        super(client, sdp, undefined, checkRequest);

        this.client.on('close', () => {
            if (this.writeStream)
                this.writeConsole?.log('RTSP WRITE client closed.');
            this.cleanup();
        });

        this.availableOptions.push('WRITE', "WRITESIZE");
    }

    flushWrites() {
        this.corkedBytes = 0;
        if (!this.writeStream?.writableCorked)
            return;
        this.writeStream.uncork();
    }

    cleanup() {
        this.flushWrites();
        const ws = this.writeStream;
        if (!ws)
            return;
        this.writeStream = undefined;
        ws?.end(() => ws?.destroy());
    }

    async write(url: string, requestHeaders: Headers) {
        const recordingFile = requestHeaders['x-scrypted-rtsp-file'];

        if (!recordingFile)
            return this.respond(400, 'Bad Request', requestHeaders, {});

        await fs.promises.mkdir(path.dirname(recordingFile), {
            recursive: true,
        });

        const truncate = requestHeaders['x-scrypted-rtsp-file-truncate'];

        // this.writeConsole?.log('RTSP WRITE file', file);

        // truncation preparation must happen before cleanup.
        let truncateWriteStream: fs.WriteStream;
        if (truncate) {
            try {
                const d = new Deferred<number>();
                fs.open(truncate, 'w', (e, fd) => {
                    if (e)
                        d.reject(e);
                    else
                        d.resolve(fd);
                });
                const fd = await d.promise;
                try {
                    await fs.promises.rename(truncate, recordingFile);
                    truncateWriteStream = fs.createWriteStream(undefined, {
                        fd,
                        highWaterMark,
                    })
                    // this.writeConsole?.log('truncating', truncate);
                }
                catch (e) {
                    fs.close(fd, () => { });
                    throw e;
                }
            }
            catch (e) {
                this.writeConsole?.warn('RTSP WRITE truncate target removed', truncate, e);
            }
        }

        // everything after this point must be sync due to cleanup potentially causing dangling state.
        this.cleanup();
        this.segmentBytesWritten = 0;

        this.writeStream = truncateWriteStream || fs.createWriteStream(recordingFile, {
            highWaterMark,
        });
        this.writeStream.on('error', e => {
            this.writeConsole?.error('RTSP WRITE error', e);
        });
        this.respond(200, 'OK', requestHeaders, {});
    }

    writesize(url: string, requestHeaders: Headers) {
        // the reported size should not run ahead of the file.
        this.flushWrites();
        this.respond(200, 'OK', requestHeaders, {
            'x-scrypted-rtsp-file-size': this.segmentBytesWritten.toString(),
        });
    }

    writeRtpPayload(header: Buffer, rtp: Buffer): boolean {
        if (!this.writeStream)
            return super.writeRtpPayload(header, rtp);

        this.segmentBytesWritten += header.length + rtp.length;
        if (this.writeStream.writableLength > bufferOverflow) {
            this.writeConsole?.error('RTSP WRITE overflowed.');
            this.cleanup();
            this.client?.destroy();
            return;
        }
        // cork the stream so packets are coalesced into a single file write per access unit.
        if (!this.writeStream.writableCorked) {
            this.writeStream.cork();
            this.corkedBytes = 0;
        }
        this.corkedBytes += header.length + rtp.length;
        this.writeStream.write(header);
        const ret = this.writeStream.write(rtp);
        // the RTP marker bit is set on the last packet of an access unit. flushing there
        // keeps batches aligned to complete frames; the size cap covers streams that do
        // not set per-frame markers (audio, RTMP, or buggy firmware).
        const isMarker = rtp.length >= 2 && !!(rtp[1] & 0x80);
        if (isMarker || this.corkedBytes >= maxCorkedBytes)
            this.flushWrites();
        return ret;
    }
}