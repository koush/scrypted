import { BufferConverter, DeviceManager, FFmpegInput, MediaConverter, MediaManager, MediaObjectCreateOptions, MediaObject as MediaObjectInterface, MediaStreamUrl, ScryptedDevice, ScryptedInterface, ScryptedInterfaceProperty, ScryptedMimeTypes, ScryptedNativeId, SystemDeviceState, SystemManager } from "@scrypted/types";
import fs from 'fs';
import mime from 'mime-types';
import Graph from 'node-dijkstra';
import path from 'path';
import MimeType from 'whatwg-mimetype';
import { getScryptedFFmpegPath } from './ffmpeg-path';
import { MediaObject } from "./mediaobject";
import { MediaObjectRemote } from "./plugin-api";
import { RpcPeer } from "../rpc";
import { getClusterObject } from "../cluster/cluster-setup";
import { ConnectRPCObjectOptions } from "../cluster/connect-rpc-object";

function typeMatches(target: string, candidate: string): boolean {
    // candidate will accept anything
    if (candidate === '*' || target === '*')
        return true;
    return target === candidate;
}

function mimeMatches(target: MimeType, candidate: MimeType) {
    return typeMatches(target.type, candidate.type) && typeMatches(target.subtype, candidate.subtype);
}

function isWildcard(mime: MimeType): boolean {
    return mime.type === '*' || mime.subtype === '*';
}

function resolveMimeType(valueMime: MimeType, declaredMime: MimeType): MimeType {
    // fill wildcard parts of the claimed type from the converter's declared input type,
    // so an untrusted wildcard claim is checked as the concrete type it matched.
    const type = valueMime.type === '*' ? declaredMime.type : valueMime.type;
    const subtype = valueMime.subtype === '*' ? declaredMime.subtype : valueMime.subtype;
    return new MimeType(`${type}/${subtype}`);
}

type IdBufferConverter = BufferConverter & {
    id: string;
    name: string;
    requireTrusted: boolean;
};

function getBuiltinId(n: number) {
    return 'builtin-' + n;
}

export abstract class MediaManagerBase implements MediaManager {
    builtinConverters: IdBufferConverter[] = [];

    #getSystemState: () => { [id: string]: { [property: string]: SystemDeviceState } };
    #getDeviceById: <T>(id: string) => T & ScryptedDevice;
    #getPluginDeviceId: () => string;
    #getMixinConsole: (mixinId: string, nativeId: ScryptedNativeId) => Console;
    #trusted: boolean;
    #connectRPCObject: (value: any, options?: ConnectRPCObjectOptions) => Promise<any>;
    static #untrustedTypes = new Set<string>();

    static {
        this.#untrustedTypes.add(ScryptedMimeTypes.FFmpegInput);
        this.#untrustedTypes.add(ScryptedMimeTypes.FFmpegTranscodeStream);
        this.#untrustedTypes.add(ScryptedMimeTypes.Url);
        // this.#untrustedTypes.add(ScryptedMimeTypes.LocalUrl);
        // this.#untrustedTypes.add(ScryptedMimeTypes.InsecureLocalUrl);
        this.#untrustedTypes.add(ScryptedMimeTypes.MediaStreamUrl);
    }

    constructor(
        getSystemState: () => { [id: string]: { [property: string]: SystemDeviceState } },
        getDeviceById: <T>(id: string) => T & ScryptedDevice,
        getPluginDeviceId: () => string,
        getMixinConsole: (mixinId: string, nativeId: ScryptedNativeId) => Console,
        trusted: boolean,
        connectRPCObject: (value: any, options?: ConnectRPCObjectOptions) => Promise<any>,
    ) {
        this.#getSystemState = getSystemState;
        this.#getDeviceById = getDeviceById;
        this.#getPluginDeviceId = getPluginDeviceId;
        this.#getMixinConsole = getMixinConsole;
        this.#trusted = trusted;
        this.#connectRPCObject = connectRPCObject;

        for (const h of ['http', 'https']) {
            this.builtinConverters.push({
                id: getBuiltinId(this.builtinConverters.length),
                name: 'HTTP Converter',
                fromMimeType: ScryptedMimeTypes.SchemePrefix + h,
                toMimeType: ScryptedMimeTypes.MediaObject,
                requireTrusted: true,
                convert: async (data, fromMimeType, toMimeType) => {
                    const ab = await fetch(data.toString());
                    const mimeType = ab.headers.get('Content-type') || toMimeType;
                    const mo = this.createMediaObject(Buffer.from(await ab.arrayBuffer()), mimeType);
                    return mo;
                }
            });
        }

        this.builtinConverters.push({
            id: getBuiltinId(this.builtinConverters.length),
            name: 'File Converter',
            fromMimeType: ScryptedMimeTypes.SchemePrefix + 'file',
            toMimeType: ScryptedMimeTypes.MediaObject,
            requireTrusted: true,
            convert: async (data, fromMimeType, toMimeType) => {
                const url = data.toString();
                const filename = url.substring('file:'.length);

                if (toMimeType === ScryptedMimeTypes.FFmpegInput) {
                    const ffmpegInput: FFmpegInput = {
                        url,
                        inputArguments: [
                            '-i', filename,
                        ]
                    };
                    return this.createFFmpegMediaObject(ffmpegInput);
                }

                const ab = await fs.promises.readFile(filename);
                const mt = mime.lookup(filename);
                const mo = this.createMediaObject(ab, mt || 'application/octet-stream');
                return mo;
            }
        });


        this.builtinConverters.push({
            id: getBuiltinId(this.builtinConverters.length),
            name: 'Url to FFmpegInput Converter',
            fromMimeType: ScryptedMimeTypes.Url,
            toMimeType: ScryptedMimeTypes.FFmpegInput,
            requireTrusted: true,
            async convert(data, fromMimeType): Promise<Buffer> {
                const url = data.toString();
                const args: FFmpegInput = {
                    url,
                    inputArguments: [
                        '-i', url,
                    ],
                }

                return Buffer.from(JSON.stringify(args));
            }
        });

        this.builtinConverters.push({
            id: getBuiltinId(this.builtinConverters.length),
            name: 'FFmpegInput to MediaStreamUrl Converter',
            fromMimeType: ScryptedMimeTypes.FFmpegInput,
            toMimeType: ScryptedMimeTypes.MediaStreamUrl,
            requireTrusted: true,
            async convert(data: Buffer, fromMimeType: string): Promise<Buffer> {
                return data;
            }
        });

        this.builtinConverters.push({
            id: getBuiltinId(this.builtinConverters.length),
            name: 'MediaStreamUrl to FFmpegInput Converter',
            fromMimeType: ScryptedMimeTypes.MediaStreamUrl,
            toMimeType: ScryptedMimeTypes.FFmpegInput,
            requireTrusted: true,
            async convert(data, fromMimeType: string): Promise<Buffer> {
                const mediaUrl: MediaStreamUrl = JSON.parse(data.toString());

                const inputArguments: string[] = [
                    '-i', mediaUrl.url,
                ];

                const ret: FFmpegInput = Object.assign({
                    inputArguments,
                }, mediaUrl);

                if (mediaUrl.url.startsWith('rtsp')) {
                    ret.container = 'rtsp';
                    inputArguments.unshift(
                        "-rtsp_transport", "tcp",
                    );
                }

                return Buffer.from(JSON.stringify(ret));
            }
        });

        // todo: move this to snapshot plugin
        this.builtinConverters.push({
            id: getBuiltinId(this.builtinConverters.length),
            name: 'Image Converter',
            fromMimeType: 'image/*',
            toMimeType: 'image/*',
            requireTrusted: false,
            convert: async (data, fromMimeType: string): Promise<Buffer> => {
                return data as Buffer;
            }
        });
    }

    async ensureTrusted(mediaObject: MediaObjectRemote): Promise<MediaObject> {
        if (!mediaObject)
            throw new Error('Invalid MediaObject.');

        // this is an early check to avoid additional work.
        // it can't really be trusted when the value is true until cluster resolved and checked.
        if (mediaObject.trusted !== true) {
            throw new Error('Untrusted MediaObject.');
        }

        if (mediaObject instanceof MediaObject) {
            return mediaObject;
        }

        // invalid input.
        if (!RpcPeer.isRpcProxy(mediaObject))
            throw new Error('Invalid MediaObject.');

        // connect and validate
        const clusterObject = getClusterObject(mediaObject);
        if (!clusterObject)
            throw new Error('Untrusted MediaObject.');

        const remoteMediaObject = await this.#connectRPCObject(mediaObject, { requireLocal: true });
        if (!remoteMediaObject) {
            throw new Error('Untrusted MediaObject.');
        }
        if (!RpcPeer.isRpcProxy(remoteMediaObject)) {
            if (remoteMediaObject.trusted !== true)
                throw new Error('Untrusted MediaObject.');
            return remoteMediaObject;
        }
        const peer: RpcPeer | undefined = remoteMediaObject?.[RpcPeer.PROPERTY_PROXY_PEER];
        if (!peer) {
            throw new Error('Invalid MediaObject.');
        }

        const isRpcProxyMethod: (obj: any) => Promise<boolean> = await peer.getParam('isRpcProxy');
        if (!isRpcProxyMethod) {
            throw new Error('Invalid MediaObject.');
        }

        const isRpcProxy = await isRpcProxyMethod(remoteMediaObject);
        if (isRpcProxy === true) {
            throw new Error('Untrusted MediaObject.');
        }
        if (isRpcProxy !== false) {
            throw new Error('Invalid MediaObject.');
        }
        if (remoteMediaObject.trusted !== true)
            throw new Error('Untrusted MediaObject.');
        return remoteMediaObject;
    }

    async convertMediaObjectToJSON<T>(mediaObject: MediaObjectInterface, toMimeType: string): Promise<T> {
        const json = await this.convertMediaObjectToBuffer(mediaObject, toMimeType);
        // backcompat
        if (json && (Buffer.isBuffer(json) || typeof json === 'string'))
            return JSON.parse(json.toString());
        return json as T;
    }

    async getFFmpegPath(): Promise<string> {
        return getScryptedFFmpegPath();
    }

    async getFilesPath(): Promise<string> {
        const filesPath = process.env.SCRYPTED_PLUGIN_VOLUME;
        if (!filesPath)
            throw new Error('SCRYPTED_PLUGIN_VOLUME env variable not set?');
        const ret = path.join(filesPath, 'files');
        await fs.promises.mkdir(ret, {
            recursive: true,
        });
        return ret;
    }

    #getConverters(): IdBufferConverter[] {
        const bufferConverters = Object.entries(this.#getSystemState())
            .filter(([id, state]) => state[ScryptedInterfaceProperty.interfaces]?.value?.includes(ScryptedInterface.BufferConverter))
            .map(([id]) => {
                const device = this.#getDeviceById<BufferConverter>(id);
                return {
                    id,
                    name: device.name!,
                    fromMimeType: device.fromMimeType,
                    toMimeType: device.toMimeType,
                    requireTrusted: false,
                    convert(data, fromMimeType, toMimeType, options?) {
                        return device.convert(data, fromMimeType, toMimeType, options);
                    },
                } satisfies IdBufferConverter;
            });

        const mediaConverters = Object.entries(this.#getSystemState())
            .filter(([id, state]) => state[ScryptedInterfaceProperty.interfaces]?.value?.includes(ScryptedInterface.MediaConverter))
            .map(([id]) => {
                const device = this.#getDeviceById<MediaConverter & BufferConverter>(id);

                try {
                    return (device.converters || []).map(([fromMimeType, toMimeType, trusted], index) => {
                        return {
                            id: `${id}-${index}`,
                            name: device.name!,
                            fromMimeType,
                            toMimeType,
                            requireTrusted: !!trusted,
                            convert(data, fromMimeType, toMimeType, options?) {
                                // MediaConverter is injected the plugin's node runtime which may be compiled against an
                                // older sdk that does not have MediaConverter. use the older convert method instead.
                                // once BufferConverter is removed, this can be simplified to device.convertMedia.
                                return (device.convertMedia || device.convert)(data, fromMimeType, toMimeType, options);
                            },
                        } satisfies IdBufferConverter;
                    });
                }
                catch (e) {
                    return [];
                }
            });

        const converters: IdBufferConverter[] = [...mediaConverters.flat(), ...bufferConverters];

        // builtins should be after system converters. these should not be overriden by system,
        // as it could cause system instability with misconfiguration.
        converters.push(...this.builtinConverters);
        return converters;
    }

    #ensureMediaObjectRemote(mediaObject: string | MediaObjectInterface): MediaObjectRemote {
        if (typeof mediaObject === 'string') {
            const mt = mime.lookup(mediaObject);
            return this.#createMediaObjectRemote(mediaObject, mt || 'application/octet-stream');
        }
        return mediaObject as MediaObjectRemote;
    }

    async convertMediaObject<T>(mediaObject: MediaObjectInterface, toMimeType: string): Promise<T> {
        const converted = await this.#convert(this.#getConverters(), this.#ensureMediaObjectRemote(mediaObject), toMimeType);
        return converted.data;
    }

    async convertMediaObjectToInsecureLocalUrl(mediaObject: string | MediaObjectInterface, toMimeType: string): Promise<string> {
        const intermediate = await this.#convert(this.#getConverters(), this.#ensureMediaObjectRemote(mediaObject), toMimeType);
        const converted = this.#createMediaObjectRemote(intermediate.data, intermediate.mimeType);
        const url = await this.#convert(this.#getConverters(), converted, ScryptedMimeTypes.InsecureLocalUrl);
        return url.data.toString();
    }

    async convertMediaObjectToBuffer(mediaObject: MediaObjectInterface, toMimeType: string): Promise<Buffer> {
        const intermediate = await this.#convert(this.#getConverters(), this.#ensureMediaObjectRemote(mediaObject), toMimeType);
        return intermediate.data as Buffer;
    }
    async convertMediaObjectToLocalUrl(mediaObject: string | MediaObjectInterface, toMimeType: string): Promise<string> {
        const intermediate = await this.#convert(this.#getConverters(), this.#ensureMediaObjectRemote(mediaObject), toMimeType);
        const converted = this.#createMediaObjectRemote(intermediate.data, intermediate.mimeType);
        const url = await this.#convert(this.#getConverters(), converted, ScryptedMimeTypes.LocalUrl);
        return url.data.toString();
    }
    async convertMediaObjectToUrl(mediaObject: string | MediaObjectInterface, toMimeType: string): Promise<string> {
        const intermediate = await this.#convert(this.#getConverters(), this.#ensureMediaObjectRemote(mediaObject), toMimeType);
        const converted = this.#createMediaObjectRemote(intermediate.data, intermediate.mimeType);
        const url = await this.#convert(this.#getConverters(), converted, ScryptedMimeTypes.Url);
        return url.data.toString();
    }

    #createMediaObjectRemote<T extends MediaObjectCreateOptions & { trusted?: boolean }>(data: any | Buffer | Promise<string | Buffer>, mimeType: string, options?: T): MediaObjectRemote & T {
        if (!mimeType)
            throw new Error('no mimeType provided');
        if (mimeType === ScryptedMimeTypes.MediaObject)
            return data;

        if (isWildcard(new MimeType(mimeType)))
            throw new Error(`Wildcard mimeType is not allowed on media objects: ${mimeType}`);

        if (data.constructor?.name === Object.name)
            data = Buffer.from(JSON.stringify(data));

        const sourceId = typeof options?.sourceId === 'string' ? options?.sourceId : this.#getPluginDeviceId();
        options ||= {} as T;
        options.sourceId = sourceId;
        options.trusted = this.#trusted;

        return new MediaObject(mimeType, data, this.#trusted, options) as MediaObject & T;
    }

    async createFFmpegMediaObject<T extends MediaObjectCreateOptions>(ffMpegInput: FFmpegInput, options?: T): Promise<MediaObjectInterface & T> {
        return this.#createMediaObjectRemote(Buffer.from(JSON.stringify(ffMpegInput)), ScryptedMimeTypes.FFmpegInput, options);
    }

    async createMediaObjectFromUrl<T extends MediaObjectCreateOptions>(data: string, options?: T): Promise<MediaObjectInterface & T> {
        const url = new URL(data);
        const scheme = url.protocol.slice(0, -1);
        const mimeType = ScryptedMimeTypes.SchemePrefix + scheme;

        return this.#createMediaObjectRemote(data, mimeType, options);
    }

    async createMediaObject<T extends MediaObjectCreateOptions>(data: any, mimeType: string, options?: T): Promise<MediaObjectInterface & T> {
        return this.#createMediaObjectRemote(data, mimeType, options);
    }

    async #convert(converters: IdBufferConverter[], mediaObject: MediaObjectRemote, toMimeType: string): Promise<{ data: Buffer | string | any, mimeType: string }> {
        // globalThis.console.log('converting', mediaObject.mimeType, toMimeType);
        const mediaMime = new MimeType(mediaObject.mimeType);
        const outputMime = new MimeType(toMimeType);

        let untrusted: any;
        try {
            mediaObject = await this.ensureTrusted(mediaObject);
        }
        catch (e) {
            untrusted = e || new Error('untrusted media object');
        }

        if (MediaManagerBase.#untrustedTypes.has(outputMime.essence) && untrusted) {
            throw untrusted;
        }

        if (mimeMatches(mediaMime, outputMime)) {
            return {
                mimeType: outputMime.essence,
                data: await mediaObject.getData(),
            }
        }

        let sourceId = mediaObject?.sourceId;
        if (typeof sourceId !== 'string')
            sourceId = this.#getPluginDeviceId();
        const console = this.#getMixinConsole(sourceId, undefined);

        const converterMap = new Map<string, IdBufferConverter>();
        for (const c of converters) {
            converterMap.set(c.id, c);
        }

        const nodes: { [node: string]: { [edge: string]: number } } = {};
        const mediaNode: any = {};
        nodes['mediaObject'] = mediaNode;
        nodes['output'] = {};

        const minimumWeight = .000001;

        for (const toMimeType of mediaObject.toMimeTypes instanceof Array ? mediaObject.toMimeTypes : []) {
            console.log('builtin toMimeType', toMimeType);
            const id = `media-${toMimeType}`;
            converterMap.set(id, {
                id,
                name: `MediaObject to ${toMimeType}`,
                fromMimeType: mediaObject.mimeType,
                toMimeType,
                // mediaobject's convert is called implemented so trust is not required as it runs within the media object caller runtime
                requireTrusted: false,
                convert: async (data, fromMimeType, toMimeType) => {
                    return mediaObject.convert!(toMimeType);
                }
            });

            // connect the media object to the intrinsic target mime type
            mediaNode[id] = minimumWeight;

            const node: { [edge: string]: number } = nodes[id] = {};
            const convertedMime = new MimeType(toMimeType);

            // target output matches
            if (mimeMatches(outputMime, convertedMime) || toMimeType === ScryptedMimeTypes.MediaObject) {
                node['output'] = minimumWeight;
            }

            // connect the intrinsic converter to other converters
            for (const candidate of converters) {
                try {
                    const candidateMime = new MimeType(candidate.fromMimeType!);
                    if (!mimeMatches(convertedMime, candidateMime))
                        continue;
                    const outputWeight = parseFloat(candidateMime.parameters.get('converter-weight')!) || (candidateMime.essence === '*/*' ? 1000 : 1);
                    const candidateId = candidate.id;
                    node[candidateId] = outputWeight;
                }
                catch (e) {
                    // console.warn(candidate.name, 'skipping converter due to error', e)
                }
            }
        }

        for (const converter of converters) {
            try {
                const inputMime = new MimeType(converter.fromMimeType!);
                const convertedMime = new MimeType(converter.toMimeType!);
                // catch all converters should be heavily weighted so as not to use them.
                const inputWeight = parseFloat(inputMime.parameters.get('converter-weight')!) || (inputMime.essence === '*/*' ? 1000 : 1);
                // const convertedWeight = parseFloat(convertedMime.parameters.get('converter-weight')) || (convertedMime.essence === ScryptedMimeTypes.MediaObject ? 1000 : 1);
                // const conversionWeight = inputWeight + convertedWeight;
                const targetId = converter.id;
                const node: { [edge: string]: number } = nodes[targetId] = {};

                // edge matches
                for (const candidate of converters) {
                    try {
                        const candidateMime = new MimeType(candidate.fromMimeType!);
                        if (!mimeMatches(convertedMime, candidateMime))
                            continue;
                        const outputWeight = parseFloat(candidateMime.parameters.get('converter-weight')!) || (candidateMime.essence === '*/*' ? 1000 : 1);
                        const candidateId = candidate.id;
                        node[candidateId] = inputWeight + outputWeight;
                    }
                    catch (e) {
                        // console.warn(candidate.name, 'skipping converter due to error', e)
                    }
                }

                // source matches
                if (mimeMatches(mediaMime, inputMime)) {
                    mediaNode[targetId] = inputWeight;
                }

                // target output matches
                if (mimeMatches(outputMime, convertedMime) || converter.toMimeType === ScryptedMimeTypes.MediaObject) {
                    node['output'] = inputWeight;
                }
            }
            catch (e) {
                // console.warn('skipping converter due to error', e)
            }
        }

        const graph = new Graph();
        for (const id of Object.keys(nodes)) {
            graph.addNode(id, nodes[id]);
        }

        const route = graph.path('mediaObject', 'output') as Array<string>;
        if (!route || !route.length)
            throw new Error(`no converter found: ${mediaObject?.mimeType} to ${toMimeType}`);
        // pop off the mediaObject start node, no conversion necessary.
        route.shift();
        // also remove the output node.
        route.splice(route.length - 1);

        const runRoute = async (cb: (converter: IdBufferConverter, valueMime: MimeType, targetMimeType: MimeType) => Promise<void>) => {
            let valueMime = new MimeType(mediaObject.mimeType);
            const dryRun = route.slice();
            while (dryRun.length) {
                if (MediaManagerBase.#untrustedTypes.has(valueMime.essence) && untrusted) {
                    throw untrusted;
                }

                const node = dryRun.shift()!;
                const converter = converterMap.get(node)!;
                const converterFromMimeType = new MimeType(converter.fromMimeType!);

                valueMime = resolveMimeType(valueMime, converterFromMimeType);

                if (untrusted && (MediaManagerBase.#untrustedTypes.has(valueMime.essence) || MediaManagerBase.#untrustedTypes.has(converterFromMimeType.essence))) {
                    throw untrusted;
                }

                if (converter.requireTrusted && untrusted) {
                    throw untrusted;
                }

                const converterToMimeType = new MimeType(converter.toMimeType!);
                const type = converterToMimeType.type === '*' ? valueMime.type : converterToMimeType.type;
                const subtype = converterToMimeType.subtype === '*' ? valueMime.subtype : converterToMimeType.subtype;
                const targetMimeType = new MimeType(`${type}/${subtype}`);
                if (!dryRun.length && outputMime.parameters.size) {
                    for (const k of outputMime.parameters.keys()) {
                        targetMimeType.parameters.set(k, outputMime.parameters.get(k)!);
                    }
                }

                if (MediaManagerBase.#untrustedTypes.has(targetMimeType.essence) && untrusted) {
                    throw untrusted;
                }

                if (converter.toMimeType === ScryptedMimeTypes.MediaObject) {
                    await cb(converter, valueMime, outputMime);
                    return;
                }

                await cb(converter, valueMime, targetMimeType);
                valueMime = targetMimeType;
            }
        }

        // dry run for trust check
        await runRoute(async () => { })

        let finalValueMime: MimeType;
        let value: MediaObjectInterface | Buffer | any = await mediaObject.getData();
        let finalConverter: IdBufferConverter;
        await runRoute(async (converter, valueMime, targetMimeType) => {
            finalConverter = converter;
            value = await converter.convert!(value, valueMime.essence, targetMimeType.toString(), { sourceId });
            finalValueMime = targetMimeType;
        });

        if (finalConverter!.toMimeType === ScryptedMimeTypes.MediaObject) {
            const mo = value as MediaObjectInterface;
            const found = await this.convertMediaObject(mo, toMimeType);
            return {
                data: found,
                mimeType: toMimeType,
            };
        }

        return {
            data: value,
            mimeType: finalValueMime!.essence,
        };
    }
}

export class MediaManagerImpl extends MediaManagerBase {
    constructor(systemManager: SystemManager, deviceManager: DeviceManager, connectRPCObject: (value: any, options?: ConnectRPCObjectOptions) => Promise<any>) {
        super(
            () => systemManager.getSystemState(),
            <T>(id: string) => systemManager.getDeviceById<T>(id),
            () => deviceManager.getDeviceState().id,
            (mixinId, nativeId) => {
                if (typeof mixinId !== 'string')
                    return deviceManager.getDeviceConsole(nativeId);
                return deviceManager.getMixinConsole(mixinId, nativeId);
            },
            true,
            connectRPCObject,
        );
    }
}

export class MediaManagerHostImpl extends MediaManagerBase {
    constructor(pluginDeviceId: string,
        getSystemState: () => { [id: string]: { [property: string]: SystemDeviceState } },
        console: Console,
        getDeviceById: (id: string) => any,
        trusted: boolean,
        connectRPCObject: (value: any, options?: ConnectRPCObjectOptions) => Promise<any>) {
        super(getSystemState, getDeviceById, () => pluginDeviceId, () => console, trusted, connectRPCObject);
    }
}
