import { once } from 'events';
import net from 'net';

/**
 * hap-nodejs does not report listen failures, so check that the saved port can be bound before publishing.
 * Returns 0 if the port is in use, which lets the OS choose a free port that is then advertised over mDNS.
 */
export async function getAvailablePort(port: number, console: Console): Promise<number> {
    if (!port)
        return port;

    const server = net.createServer();
    try {
        server.listen(port);
        await once(server, 'listening');
    }
    catch (e) {
        if (e.code !== 'EADDRINUSE')
            return port;
        console.warn(`Port ${port} is already in use. HomeKit services will be published on a random port.`);
        return 0;
    }

    server.close();
    await once(server, 'close');
    return port;
}
