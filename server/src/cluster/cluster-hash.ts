import crypto from "crypto";
import { ClusterObject } from "./connect-rpc-object";

export function computeClusterObjectHash(o: ClusterObject, clusterSecret: string) {
    if (typeof o.id !== 'string' || !o.id)
        throw new Error('invalid cluster object id');
    if (o.address !== undefined && o.address !== null
        && (typeof o.address !== 'string' || !o.address || o.address.includes(':')))
        throw new Error('invalid cluster object address');
    if (typeof o.port !== 'number')
        throw new Error('invalid cluster object port');
    if (o.sourceKey !== undefined && o.sourceKey !== null
        && (typeof o.sourceKey !== 'string' || !o.sourceKey))
        throw new Error('invalid cluster object source key');
    if (o.proxyId !== undefined
        && (typeof o.proxyId !== 'string' || !o.proxyId))
        throw new Error('invalid cluster object proxy id');
    const sha256 = crypto.createHash('sha256').update(`${o.id}${o.address || ''}${o.port}${o.sourceKey || ''}${o.proxyId}${clusterSecret}`).digest().toString('base64');
    return sha256;
}
