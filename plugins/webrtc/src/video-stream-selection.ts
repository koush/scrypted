import type { HomeKitRTCSignalingOptions } from '@scrypted/common/src/homekit-remote-stream';
import type { RequestMediaStreamOptions } from '@scrypted/sdk';

export function getVideoStreamSelection(
    client: HomeKitRTCSignalingOptions, isLocalNetwork: boolean, transcodeBaseline: boolean,
): Pick<RequestMediaStreamOptions, 'id' | 'destination'> {
    if (client?.sframe?.profile === 'homekit' && client.homeKitRemoteStreamId)
        return { id: client.homeKitRemoteStreamId, destination: 'remote' };
    if (transcodeBaseline)
        return { destination: 'medium-resolution' };
    if (!isLocalNetwork)
        return { destination: 'remote' };
    return {};
}
