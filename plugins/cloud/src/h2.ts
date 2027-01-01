import http2 from 'http2';
import net from 'net';
import { Duplex } from 'stream';

// Large flow control windows so high bitrate streams do not stall on the
// shared connection window. The initial stream window only grants credit; it
// is not allocated up front.
const STREAM_WINDOW_SIZE = 1024 * 1024;
const CONNECTION_WINDOW_SIZE = 8 * 1024 * 1024;

const servers = new Set<http2.Http2Server>();

// The Scrypted server dials out and writes its identifier line, then runs the
// HTTP/2 server side of the connection so home.scrypted.app can open a tunnel
// stream per proxied connection.
export function createH2ServerCarrier(duplex: Duplex, localPort: number, onStream?: () => void) {
    const server = http2.createServer({
        settings: {
            maxConcurrentStreams: 1000,
            initialWindowSize: STREAM_WINDOW_SIZE,
        },
    });
    servers.add(server);

    server.on('session', session => {
        session.on('connect', () => session.setLocalWindowSize(CONNECTION_WINDOW_SIZE));
        session.on('error', () => duplex.destroy());
    });
    server.on('error', () => duplex.destroy());

    server.on('stream', (stream) => {
        onStream?.();
        const local = net.connect({
            port: localPort,
            host: '127.0.0.1',
        });
        stream.on('error', () => local.destroy());
        stream.on('close', () => local.destroy());
        local.on('error', () => stream.destroy());
        local.on('close', () => {
            if (!local.readableEnded)
                stream.destroy();
        });
        stream.respond({ ':status': 200 });
        stream.pipe(local).pipe(stream);
    });

    duplex.on('close', () => {
        servers.delete(server);
        server.close();
    });

    server.emit('connection', duplex);
}
