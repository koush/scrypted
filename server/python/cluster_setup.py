from __future__ import annotations

import asyncio
import base64
import hashlib
import os
from asyncio.events import AbstractEventLoop
from collections.abc import Mapping
from typing import Any

import rpc
import rpc_reader
from typing import TypedDict, Callable


class ClusterObject(TypedDict):
    id: str
    address: str
    port: int
    proxyId: str
    sourceKey: str
    sha256: str


def isClusterAddress(address: str):
    return not address or address == os.environ.get("SCRYPTED_CLUSTER_ADDRESS", None)


def getClusterPeerKey(address: str, port: int):
    return f"{address}:{port}"


def getClusterObject(value: Any):
    clusterObject = getattr(value, "__cluster", None)
    if clusterObject is None or type(clusterObject) is not dict:
        return None
    return clusterObject


class ClusterSetup:
    def __init__(self, loop: AbstractEventLoop, peer: rpc.RpcPeer):
        self.loop = loop
        self.peer = peer
        self.clusterId: str = None
        self.clusterSecret: str = None
        self.clusterAddress: str = None
        self.clusterPort: int = None
        self.SCRYPTED_CLUSTER_ADDRESS: str = None
        self.clusterPeers: Mapping[str, asyncio.Future[rpc.RpcPeer]] = {}
        self.clusterPeersResolved: Mapping[str, rpc.RpcPeer] = {}

    def clusterPeersSet(self, key: str, peerFuture):
        self.clusterPeers[key] = peerFuture

        def resolved(future):
            if self.clusterPeers.get(key, None) is not peerFuture:
                return
            try:
                peer = future.result()
            except BaseException:
                return
            self.clusterPeersResolved[key] = peer

        peerFuture.add_done_callback(resolved)

    def clusterPeersDelete(self, key: str):
        self.clusterPeers.pop(key, None)
        self.clusterPeersResolved.pop(key, None)

    async def resolveObject(self, id: str, sourceKey: str, options: dict = None):
        sourcePeer: rpc.RpcPeer = (
            self.peer
            if not sourceKey
            else await rpc.maybe_await(self.clusterPeers.get(sourceKey, None))
        )
        if not sourcePeer:
            return
        ret = sourcePeer.localProxyMap.get(id, None)
        if (
            options
            and options.get("requireLocal", None)
            and isinstance(ret, rpc.RpcProxy)
        ):
            return
        return ret

    async def connectClusterObject(self, o: ClusterObject, options: dict = None):
        sha256 = self.computeClusterObjectHash(o)
        if sha256 != o["sha256"]:
            raise Exception("secret incorrect")
        if o.get("id", None) != self.clusterId:
            raise Exception("invalid cluster id")
        return await self.resolveObject(
            o.get("proxyId", None), o.get("sourceKey", None), options
        )

    def onProxySerialization(
        self, peer: rpc.RpcPeer, value: Any, sourceKey: str = None
    ):
        properties: dict = rpc.RpcPeer.prepareProxyProperties(value) or {}
        clusterEntry = getClusterObject(properties)

        if clusterEntry:
            try:
                if self.computeClusterObjectHash(clusterEntry) != clusterEntry.get("sha256", None):
                    clusterEntry = None
            except:
                clusterEntry = None

        proxyId: str
        existing = peer.localProxied.get(value, None)
        if existing:
            proxyId = existing["id"]
        else:
            proxyId = (
                clusterEntry and clusterEntry.get("proxyId", None)
            ) or rpc.RpcPeer.generateId()

        if clusterEntry:
            if (
                isClusterAddress(clusterEntry.get("address", None))
                and self.clusterPort == clusterEntry.get("port", None)
                and sourceKey != clusterEntry.get("sourceKey", None)
            ):
                clusterEntry = None

        if not clusterEntry:
            clusterEntry: ClusterObject = {
                "id": self.clusterId,
                "proxyId": proxyId,
                "address": self.SCRYPTED_CLUSTER_ADDRESS,
                "port": self.clusterPort,
                "sourceKey": sourceKey,
            }
            clusterEntry["sha256"] = self.computeClusterObjectHash(clusterEntry)
            properties["__cluster"] = clusterEntry

        return proxyId, properties

    def onProxyDeserialization(self, proxy: Any):
        o = getClusterObject(proxy)
        if not o:
            return None
        sha256 = self.computeClusterObjectHash(o)
        if sha256 != o.get("sha256", None):
            raise Exception("secret incorrect")
        if o.get("id", None) != self.clusterId:
            raise Exception("invalid cluster id")
        sourceKey = o.get("sourceKey", None)
        sourcePeer = (
            self.clusterPeersResolved.get(sourceKey, None) if sourceKey else self.peer
        )
        if not sourcePeer or not sourcePeer.localProxyMap:
            return None
        ret = sourcePeer.localProxyMap.get(o.get("proxyId", None), None)
        if not ret or isinstance(ret, rpc.RpcProxy):
            return None
        return ret

    async def initializeCluster(self, options: dict):
        if self.clusterPort:
            return
        self.clusterId = options["clusterId"]
        self.clusterSecret = options["clusterSecret"]
        self.clusterWorkerId = options.get("clusterWorkerId", None)
        self.SCRYPTED_CLUSTER_ADDRESS = os.environ.get("SCRYPTED_CLUSTER_ADDRESS", None)

        async def handleClusterClient(
            reader: asyncio.StreamReader, writer: asyncio.StreamWriter
        ):
            clusterPeerAddress, clusterPeerPort = writer.get_extra_info("peername")
            clusterPeerKey = getClusterPeerKey(clusterPeerAddress, clusterPeerPort)
            rpcTransport = rpc_reader.RpcStreamTransport(reader, writer)
            peer: rpc.RpcPeer
            peer, peerReadLoop = await rpc_reader.prepare_peer_readloop(
                self.loop, rpcTransport
            )
            peer.onProxySerialization = lambda value: self.onProxySerialization(
                peer, value, clusterPeerKey
            )
            peer.onProxyDeserialization = self.onProxyDeserialization
            future: asyncio.Future[rpc.RpcPeer] = asyncio.Future()
            future.set_result(peer)
            self.clusterPeersSet(clusterPeerKey, future)
            peer.params["connectRPCObject"] = lambda o, options=None: self.connectClusterObject(o, options)
            peer.params["isRpcProxy"] = lambda o: isinstance(o, rpc.RpcProxy)
            try:
                await peerReadLoop()
            except:
                pass
            finally:
                self.clusterPeersDelete(clusterPeerKey)
                peer.kill("cluster client killed")
                writer.close()
                try:
                    await writer.wait_closed()
                except:
                    pass

        clusterRpcServerInfo = await cluster_listen_zero(handleClusterClient)
        self.clusterPort = clusterRpcServerInfo["port"]
        self.peer.onProxySerialization = lambda value: self.onProxySerialization(
            self.peer, value, None
        )
        self.peer.onProxyDeserialization = self.onProxyDeserialization
        del self.peer.params["initializeCluster"]

    def computeClusterObjectHash(self, o: ClusterObject) -> str:
        if not isinstance(o, dict):
            raise Exception("invalid cluster object")
        if not isinstance(o.get("id"), str) or not o["id"]:
            raise Exception("invalid cluster object id")
        address = o.get("address", None)
        if address is not None and (
            not isinstance(address, str) or not address or ":" in address
        ):
            raise Exception("invalid cluster object address")
        port = o.get("port", None)
        if not isinstance(port, (int, float)) or isinstance(port, bool):
            raise Exception("invalid cluster object port")
        sourceKey = o.get("sourceKey", None)
        if sourceKey is not None and (
            not isinstance(sourceKey, str) or not sourceKey
        ):
            raise Exception("invalid cluster object source key")
        proxyId = o.get("proxyId", None)
        if not isinstance(proxyId, str) or not proxyId:
            raise Exception("invalid cluster object proxy id")
        m = hashlib.sha256()
        m.update(
            bytes(
                # The use of ` o.get(key, None) or '' ` is to ensure that optional fields
                # are omitted from the hash, matching the JS implementation. Otherwise, since
                # the dict may contain the keys initialized to None, ` o.get(key, '') ` would
                # return None instead of ''.
                f"{o['id']}{o.get('address', None) or ''}{o['port']}{o.get('sourceKey', None) or ''}{o['proxyId']}{self.clusterSecret}",
                "utf8",
            )
        )
        return base64.b64encode(m.digest()).decode("utf-8")

    def ensureClusterPeer(self, address: str, port: int):
        if isClusterAddress(address):
            address = "127.0.0.1"
        clusterPeerKey = getClusterPeerKey(address, port)
        clusterPeerPromise = self.clusterPeers.get(clusterPeerKey)
        if clusterPeerPromise:
            return clusterPeerPromise

        async def connectClusterPeer():
            try:
                reader, writer = await asyncio.open_connection(address, port)
                sourceAddress, sourcePort = writer.get_extra_info("sockname")
                if (
                    sourceAddress != self.SCRYPTED_CLUSTER_ADDRESS
                    and sourceAddress != "127.0.0.1"
                ):
                    print("source address mismatch", sourceAddress)
                rpcTransport = rpc_reader.RpcStreamTransport(reader, writer)
                clusterPeer, peerReadLoop = await rpc_reader.prepare_peer_readloop(
                    self.loop, rpcTransport
                )
                clusterPeer.onProxySerialization = (
                    lambda value: self.onProxySerialization(
                        clusterPeer, value, clusterPeerKey
                    )
                )
                clusterPeer.onProxyDeserialization = self.onProxyDeserialization
            except:
                self.clusterPeersDelete(clusterPeerKey)
                raise

            async def run_loop():
                try:
                    await peerReadLoop()
                except:
                    pass
                finally:
                    self.clusterPeersDelete(clusterPeerKey)
                    clusterPeer.kill("cluster peer killed")
                    writer.close()
                    try:
                        await writer.wait_closed()
                    except:
                        pass

            asyncio.run_coroutine_threadsafe(run_loop(), self.loop)
            return clusterPeer

        clusterPeerPromise = self.loop.create_task(connectClusterPeer())

        self.clusterPeersSet(clusterPeerKey, clusterPeerPromise)
        return clusterPeerPromise

    async def connectRPCObject(self, value, options: dict = None):
        clusterObject = getClusterObject(value)
        if clusterObject is None:
            return value

        if self.computeClusterObjectHash(clusterObject) != clusterObject.get("sha256", None):
            raise Exception("invalid cluster object signature")

        if clusterObject.get("id", None) != self.clusterId:
            raise Exception("invalid cluster id")

        address = clusterObject.get("address", None)
        port = clusterObject["port"]
        proxyId = clusterObject["proxyId"]
        if isClusterAddress(address) and port == self.clusterPort:
            return await self.connectClusterObject(clusterObject, options)

        clusterPeerPromise = self.ensureClusterPeer(address, port)

        clusterPeer = await clusterPeerPromise
        weakref = clusterPeer.remoteWeakProxies.get(proxyId, None)
        existing = weakref() if weakref else None
        requireLocal = options and options.get("requireLocal", None)
        if existing and not requireLocal:
            return existing

        peerConnectRPCObject = clusterPeer.tags.get("connectRPCObject")
        if not peerConnectRPCObject:
            peerConnectRPCObject = await clusterPeer.getParam("connectRPCObject")
            clusterPeer.tags["connectRPCObject"] = peerConnectRPCObject
        # Older Python workers only accept one positional argument.
        if options is None:
            newValue = await peerConnectRPCObject(clusterObject)
        else:
            newValue = await peerConnectRPCObject(clusterObject, options)
        if not newValue:
            raise Exception("rpc object not found?")
        return newValue


class ClusterServerListener(TypedDict):
    server: asyncio.Server
    port: int


async def cluster_listen_zero(
    callback: Callable[[asyncio.StreamReader, asyncio.StreamWriter]]
) -> ClusterServerListener:
    SCRYPTED_CLUSTER_ADDRESS = os.getenv("SCRYPTED_CLUSTER_ADDRESS")
    if not SCRYPTED_CLUSTER_ADDRESS or SCRYPTED_CLUSTER_ADDRESS == "127.0.0.1":
        server = await asyncio.start_server(callback, host="127.0.0.1", port=0)
        port = server.sockets[0].getsockname()[1]
        return {
            "server": server,
            "port": port,
        }

    # need to listen on the cluster address and 127.0.0.1 on the same port.
    retries = 5
    while retries > 0:
        cluster_server = await asyncio.start_server(
            callback, host=SCRYPTED_CLUSTER_ADDRESS, port=0
        )
        port = cluster_server.sockets[0].getsockname()[1]

        try:
            local_server = await asyncio.start_server(
                callback, host="127.0.0.1", port=port
            )

            future = asyncio.ensure_future(local_server.wait_closed())
            future.add_done_callback(lambda: local_server.close())

            return {
                "server": cluster_server,
                "port": port,
            }
        except:
            # Port may be in use, keep trying.
            cluster_server.close()
            retries -= 1

    raise Exception("failed to bind to cluster address.")
