import { timeoutPromise } from '@scrypted/common/src/promise-utils';
import { once } from 'events';
import type { Config } from '@koush/werift-src/packages/rtp/src/srtp/session';
import { ResponseMediaStreamOptions } from '@scrypted/sdk';
import dgram from 'dgram';
import { PrepareStreamRequest, StartStreamRequest } from '../../hap';

export interface CameraStreamingSession {
    killed: boolean;
    kill: () => void;
    killPromise: Promise<void>;
    prepareRequest: PrepareStreamRequest;
    startRequest: StartStreamRequest;
    videossrc: number;
    audiossrc: number;
    aconfig: Config;
    vconfig: Config;
    videoReturn: dgram.Socket;
    audioReturn: dgram.Socket;
    startVideoRtcpWait: ReturnType<typeof prepareVideoRtcp>;
    videoReturnRtcpReady: Promise<any>;
    tryReconfigureBitrate?: (reason: string, bitrate: number) => void;
    mediaStreamOptions?: ResponseMediaStreamOptions;
}

export function prepareVideoRtcp(socket: dgram.Socket, targetAddress: string, console: Console) {
    // The controller can send its first report as soon as it learns the return port.
    // Only remember readiness. Normal SRTCP processing starts with the stream.
    let lastReport: number | undefined;
    const onMessage = (data: Buffer, peer: dgram.RemoteInfo) => {
        if (peer.address !== targetAddress || data.length < 8 || data[0] >> 6 !== 2)
            return;
        const type = data[1];
        if (type !== 200 && type !== 201)
            return;
        const length = (data.readUInt16BE(2) + 1) * 4;
        const minimum = (type === 200 ? 28 : 8) + (data[0] & 31) * 24;
        if (length >= minimum && length <= data.length)
            lastReport = Date.now();
    };
    const cleanup = () => {
        socket.off('message', onMessage);
        socket.off('close', cleanup);
    };
    socket.on('message', onMessage);
    socket.once('close', cleanup);

    return (wait: boolean) => {
        cleanup();
        if (!wait || (lastReport !== undefined && Date.now() - lastReport <= 1000))
            return;
        return timeoutPromise(1000, once(socket, 'message')).catch(() => {
            console.warn('Video RTCP Packet timed out. There may be a network (routing/firewall) issue preventing the Apple device sending UDP packets back to Scrypted.');
        });
    };
}

// this is a workaround for a bug seen in:
// ios 15.5 beta 1
// ios 15.5 beta 2
// ios 15.5 beta 4 (3 seemed fine)
// macos 12.3 beta 1

// bug seems resolved:
// macos 12.4

// bug is still present:
// ios 15.5 RC
export async function waitForFirstVideoRtcp(console: Console, session: CameraStreamingSession) {
    if (!session.videoReturnRtcpReady)
        return;
    console.log('Waiting for video RTCP packet before sending video.');
    await session.videoReturnRtcpReady;
    console.log('Received first video RTCP packet.');
}
