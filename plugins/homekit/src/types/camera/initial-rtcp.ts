import type { CameraController, PrepareStreamRequest } from '../../hap';

export function shouldWaitForVideoRtcp(request: Pick<PrepareStreamRequest, 'sessionID' | 'targetAddress'>,
    controller: CameraController | undefined, directAddresses: string[] | undefined,
    mode: { forceSlowConnection: boolean, isLowBandwidth: boolean, isWatch: boolean, hasHomeHub: boolean }) {
    if (mode.forceSlowConnection || mode.isLowBandwidth)
        return true;
    if (mode.hasHomeHub)
        return false;
    if (mode.isWatch || !directAddresses?.length)
        return true;

    // A media destination alone does not identify the controller requesting it.
    const stream = controller?.streamManagements.find(s => s.sessionIdentifier === request.sessionID);
    // HAP-NodeJS keeps the connection private and can clear it during teardown.
    const peer = stream?.['activeConnection'];
    if (!peer?.isAuthenticated?.())
        return true;

    const target = request.targetAddress.replace(/^::ffff:/, '');
    return peer.remoteAddress?.replace(/^::ffff:/, '') !== target
        || !directAddresses.some(address => address.replace(/^::ffff:/, '') === target);
}
