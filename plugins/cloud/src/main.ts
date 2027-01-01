import { Deferred } from "@scrypted/common/src/deferred";
import sdk, { HttpRequest, HttpRequestHandler, HttpResponse, MediaConverter, MediaObject, MediaObjectOptions, OauthClient, PushHandler, ScryptedDeviceBase, ScryptedInterface, ScryptedMimeTypes, Setting, Settings } from "@scrypted/sdk";
import { StorageSettings } from "@scrypted/sdk/storage-settings";
import { ChildProcess, execFile } from "child_process";
import * as cloudflared from 'cloudflared';
import crypto from 'crypto';
import { once } from 'events';
import { backOff } from "exponential-backoff";
import http from 'http';
import HttpProxy from 'http-proxy';
import https from 'https';
import upnp from 'nat-upnp';
import net from 'net';
import os from 'os';
import path from 'path';
import { Duplex } from 'stream';
import tls from 'tls';
import { readLine } from '../../../common/src/read-stream';
import { sleep } from '../../../common/src/sleep';
import { createSelfSignedCertificate } from '../../../server/src/cert';
import { httpFetch } from '../../../server/src/fetch/http-fetch';
import { getUsableNetworkAddresses } from '../../../server/src/ip';
import { ensureWildcardCertificate, inspectCertificate } from './acme';
import { encodeIpv6Label } from './ipv6';
import { installCloudflared } from "./cloudflared-install";
import { createLocallyManagedTunnel, runLocallyManagedTunnel } from "./cloudflared-local-managed";
import { waitForTunnelReady } from "./cloudflared-ready";
import { createH2ServerCarrier } from './h2';
import { PushManager } from './push';
import { qsparse, qsstringify } from "./qs";

const { deviceManager, endpointManager, systemManager } = sdk;

export const DEFAULT_SENDER_ID = '827888101440';
const SCRYPTED_SERVER = localStorage.getItem('scrypted-server') || 'home.scrypted.app';
const SCRYPTED_TUNNEL_SERVER = localStorage.getItem('scrypted-server') || 'tunnel.scrypted.app';
const SCRYPTED_SERVER_PORT = 4001;
const SCRYPTED_TUNNEL_PORT = 4002;

const SCRYPTED_CLOUD_MESSAGE_PATH = '/_punch/cloudmessage';
const registrationTimeout = 15_000;

function encodeIpLabel(address: string) {
    if (address.toLowerCase().startsWith('::ffff:')) {
        const mapped = address.slice(7);
        if (net.isIP(mapped) === 4)
            address = mapped;
    }
    if (net.isIP(address) === 4)
        return address.replace(/\./g, '-');
    if (net.isIP(address) === 6)
        return encodeIpv6Label(address);
}

function formatHttpsUrl(host: string, port: number) {
    return `https://${host}${Number(port) === 443 ? '' : `:${port}`}`;
}

function formatHttpsHost(host: string, port: number) {
    if (net.isIP(host) === 6)
        host = `[${host}]`;
    return formatHttpsUrl(host, port);
}

function renderAddressLinks(addresses: string[]) {
    return addresses
        .map(address => `<div style="margin-bottom: 8px;"><a href="${address}" target="_blank">${address}</a></div>`)
        .join('');
}

class ScryptedCloud extends ScryptedDeviceBase implements OauthClient, Settings, MediaConverter, HttpRequestHandler {
    cloudflareTunnel: string;
    private cloudflared?: { child: ChildProcess, exited: Promise<void>, stopRequested: boolean };
    private cloudflaredRunning = false;
    manager = new PushManager(DEFAULT_SENDER_ID);
    server: http.Server;
    secureServer: https.Server;
    proxy: HttpProxy;
    private proxyReady: Promise<void>;
    private wildcardCertificatePromise?: Promise<void>;
    private loggedCertificateFingerprint?: string;
    private clientDomain?: string;
    private localAddresses: string[] = [];
    whitelisted = new Map<string, string>();
    cloudLoginNonces = new Set<string>();
    reregisterTimer: NodeJS.Timeout;
    storageSettings = new StorageSettings(this, {
        token_info: {
            hide: true,
        },
        stateNonce: {
            hide: true,
        },
        lastPersistedRegistrationId: {
            hide: true,
        },
        registrationSecret: {
            hide: true,
            persistedDefaultValue: crypto.randomBytes(8).toString('base64'),
        },
        cloudMessageToken: {
            hide: true,
            persistedDefaultValue: crypto.randomBytes(8).toString('hex'),
        },
        serverId: {
            hide: true,
            persistedDefaultValue: crypto.randomBytes(8).toString('hex'),
        },
        forwardingMode: {
            title: "Forwarding Mode",
            description: "The forwarding mode used to expose this server to the internet.",
            choices: [
                "Default",
                "UPNP",
                "Router Forward",
                "Custom Domain",
                "Cloud Forward Only",
            ],
            defaultValue: 'Default',
            onPut: (oldMode, newMode) => {
                if (oldMode !== newMode)
                    this.storageSettings.values.lastPersistedUpnpPort = undefined;
                this.scheduleRefreshPortForward();
            },
        },
        directAddresses: {
            title: 'Direct Address',
            type: 'html',
            readonly: true,
            onGet: async () => {
                return {
                    hide: !this.getDirectAddresses().length,
                };
            },
            mapGet: () => renderAddressLinks(this.getDirectAddresses()),
        },
        directLocalAddresses: {
            title: 'Direct Local Addresses',
            type: 'html',
            readonly: true,
            onGet: async () => {
                return {
                    hide: !this.getLocalDirectLocalAddresses().length,
                };
            },
            mapGet: () => renderAddressLinks(this.getLocalDirectLocalAddresses()),
        },
        hostname: {
            title: 'Hostname',
            description: 'The hostname to reach this Scrypted server on https port 443. Requires a valid SSL certificate.',
            placeholder: 'my-server.dyndns.com',
            onPut: () => this.scheduleRefreshPortForward(),
        },
        duckDnsToken: {
            hide: true,
            title: 'Duck DNS Token',
            placeholder: 'xxxxx123456',
            onPut: () => {
                this.storageSettings.values.duckDnsCertValid = false;
                this.log.a('Reload the Scrypted Cloud Plugin to apply the Duck DNS change.');
            }
        },
        duckDnsHostname: {
            hide: true,
            title: 'Duck DNS Hostname',
            placeholder: 'my-scrypted.duckdns.org',
            onPut: () => {
                this.storageSettings.values.duckDnsCertValid = false;
                this.log.a('Reload the Scrypted Cloud Plugin to apply the Duck DNS change.');
            }
        },
        duckDnsCertValid: {
            type: 'boolean',
            hide: true,
        },
        upnpPort: {
            title: 'From Port',
            description: "The external network port on router used by port forwarding.",
            type: 'number',
            onPut: (ov, nv) => {
                if (ov !== nv)
                    this.scheduleRefreshPortForward();
            },
        },
        securePort: {
            title: 'Forward Port',
            description: 'The internal https port used by the Scrypted Cloud plugin. Connections must be forwarded to this port on this server\'s internal IP address.',
            type: 'number',
            onPut: (ov, nv) => {
                if (ov && ov !== nv)
                    this.log.a('Reload the Scrypted Cloud Plugin to apply the port change.');
            }
        },
        upnpStatus: {
            title: 'UPNP Status',
            description: 'The status of the UPNP NAT reservation.',
            readonly: true,
            mapGet: () => {
                return this.upnpStatus;
            },
        },
        lastPersistedUpnpPort: {
            hide: true,
            type: 'number',
        },
        lastPersistedIp: {
            hide: true,
        },
        externalIp: {
            hide: true,
        },
        certificate: {
            hide: true,
            json: true,
        },
        cloudflareEnabled: {
            group: 'Cloudflare',
            title: 'Cloudflare',
            type: 'boolean',
            description: 'Optional: Create a Cloudflare Tunnel to this server at a random domain name. Providing a Cloudflare token will allow usage of a custom domain name.',
            defaultValue: true,
        },
        cloudflaredTunnelToken: {
            group: 'Cloudflare',
            title: 'Cloudflare Tunnel Token',
            description: 'Optional: Enter the Cloudflare token from the Cloudflare Dashbaord to track and manage the tunnel remotely.',
            onPut: () => {
                this.requestCloudflaredStop();
            },
            // this has been deprecated in favor of locally managed tunnels.
            hide: true,
        },
        cloudflaredTunnelCredentials: {
            group: 'Cloudflare',
            json: true,
            hide: true,
        },
        cloudflaredTunnelCustomDomain: {
            group: 'Cloudflare',
            title: 'Cloudflare Tunnel Custom Domain',
            placeholder: 'scrypted.example.com',
            description: 'Optional: Host a custom domain with Cloudflare. After setting the domain, complete the Cloudflare browser login link shown in Scrypted Cloud Plugin Console.',
            mapPut: (ov, nv) => {
                try {
                    const url = new URL(nv);
                    return url.hostname;
                }
                catch (e) {
                    return nv;
                }
            },
            onPut: (_, nv) => {
                if (!nv)
                    this.storageSettings.values.cloudflaredTunnelCredentials = undefined;
                this.doCloudflaredLogin(nv);
            },
            console: true,
        },
        cloudflaredTunnelLoginUrl: {
            group: 'Cloudflare',
            type: 'html',
            title: 'Cloudflare Tunnel Login',
            hide: true,
        },
        cloudflaredTunnelUrl: {
            group: 'Cloudflare',
            title: 'Cloudflare Tunnel URL',
            description: 'Cloudflare Tunnel URL is a randomized cloud connection, unless a Cloudflare Tunnel Token is provided.',
            readonly: true,
            mapGet: () => this.cloudflareTunnel || 'Unavailable',
        },
        serverName: {
            group: 'Connection',
            title: 'Server Name',
            description: 'The name of this server. This is used to identify this server in the Scrypted Cloud.',
            persistedDefaultValue: os.hostname()?.split('.')[0] || 'Scrypted Server',
        },
        connectHomeScryptedApp: {
            group: 'Connection',
            title: `Connect to ${SCRYPTED_SERVER}`,
            description: `Connect this server to ${SCRYPTED_SERVER}. This is required to use the Scrypted Cloud.`,
            type: 'boolean',
            persistedDefaultValue: true,
        },
        register: {
            group: 'Connection',
            title: 'Register',
            type: 'button',
            onPut: () => {
                this.manager.registrationId.then(r => this.sendRegistrationId(r))
            },
            description: 'Register server with Scrypted Cloud.',
        },
        testPortForward: {
            group: 'Connection',
            title: 'Test Port Forward',
            type: 'button',
            onPut: () => this.testPortForward(),
            description: 'Test the port forward connection from Scrypted Cloud.',
        },
        additionalCorsOrigins: {
            title: "Additional CORS Origins",
            description: "Debugging purposes only. DO NOT EDIT.",
            group: 'CORS',
            multiple: true,
            combobox: true,
            defaultValue: [],
        }
    });
    upnpInterval: NodeJS.Timeout;
    upnpClient = upnp.createClient();
    upnpStatus = 'Starting';
    randomBytes = crypto.randomBytes(16).toString('base64');
    healthCheckToken = crypto.randomBytes(16).toString('hex');
    reverseConnections = new Set<Duplex>();
    cloudflaredLoginController?: AbortController;
    healthCheckInterval?: NodeJS.Timeout;

    get portForwardingDisabled() {
        const { forwardingMode } = this.storageSettings.values;
        return forwardingMode === 'Default' || forwardingMode === 'Cloud Forward Only';
    }

    get cloudflareTunnelHost() {
        if (!this.cloudflareTunnel)
            return;
        return new URL(this.cloudflareTunnel).host;
    }

    constructor() {
        super();

        this.converters = [
            [ScryptedMimeTypes.LocalUrl, ScryptedMimeTypes.Url, false],
            [ScryptedMimeTypes.PushEndpoint, ScryptedMimeTypes.Url, false],
            ['*/*', ScryptedMimeTypes.ServerId, false],
        ];
        // legacy cleanup
        this.fromMimeType = undefined;
        this.toMimeType = undefined;
        deviceManager.onDevicesChanged({
            devices: [],
        });

        this.storageSettings.settings.upnpStatus.onGet = async () => {
            return {
                hide: this.storageSettings.values.forwardingMode !== 'UPNP',
            }
        };

        this.storageSettings.settings.upnpPort.onGet = async () => {
            if (this.storageSettings.values.forwardingMode === 'Router Forward') {
                return {
                    description: 'The external port to forward through your router.',
                }
            }
            else if (this.storageSettings.values.forwardingMode === 'UPNP') {
                return {
                    description: 'The external port that will be reserved by UPNP on your router.',
                }
            }
            return {
                hide: true,
            }
        };

        this.storageSettings.settings.securePort.onGet = async () => {
            const hide = this.portForwardingDisabled;
            return {
                hide,
            }
        };

        this.storageSettings.settings.hostname.onGet = async () => {
            return {
                hide: this.storageSettings.values.forwardingMode !== 'Custom Domain',
            }
        };

        this.storageSettings.settings.cloudflaredTunnelCustomDomain.onGet =
            this.storageSettings.settings.cloudflaredTunnelUrl.onGet = async () => {
                return {
                    hide: !this.storageSettings.values.cloudflareEnabled,
                }
            };


        if (!this.storageSettings.values.certificate)
            this.storageSettings.values.certificate = createSelfSignedCertificate();

        if (this.storageSettings.values.cloudflaredTunnelCustomDomain && !this.storageSettings.values.cloudflaredTunnelCredentials)
            this.storageSettings.values.cloudflaredTunnelCustomDomain = undefined;

        // Disabled was identical to Default; migrate stored values.
        if (this.storageSettings.values.forwardingMode === 'Disabled')
            this.storageSettings.values.forwardingMode = 'Default';

        if (this.storageSettings.values.forwardingMode === 'Cloud Forward')
            this.storageSettings.values.forwardingMode = 'Cloud Forward Only';

        this.log.clearAlerts();

        this.proxyReady = this.setupProxyServer();
        this.certificateLoop();
        this.refreshLocalAddresses();
        this.updateCors();

        const observeRegistrations = () => {
            this.manager.on('registrationId', async (registrationId) => {
                // currently the fcm registration id never changes, so, there's no need.
                // if ever adding clockwork push, uncomment this.
                this.sendRegistrationId(registrationId);
            });

            // Stagger periodic checks after synchronized plugin updates. Renew within the UPnP lease.
            const interval = 30 * 60 * 1000;
            this.upnpInterval = setTimeout(() => {
                this.upnpInterval = setInterval(() => this.refreshPortForward(), interval);
                this.refreshPortForward();
            }, crypto.randomInt(60 * 1000, interval));
            this.refreshPortForward();
        }

        // auto login from electron
        if (!this.storageSettings.values.token_info && process.env.SCRYPTED_CLOUD_TOKEN) {
            this.storageSettings.values.token_info = process.env.SCRYPTED_CLOUD_TOKEN;
            this.manager.registrationId.then(r => {
                this.sendRegistrationId(r, true);
                this.proxyReady.then(observeRegistrations);
            });
        }
        else {
            this.manager.registrationId.then(async registrationId => {
                if (this.storageSettings.values.lastPersistedRegistrationId !== registrationId)
                    this.sendRegistrationId(registrationId);
            });

            this.proxyReady.then(observeRegistrations);
        }
    }

    private async certificateLoop() {
        let backoff = 0;
        while (true) {
            await this.proxyReady;
            if (!this.storageSettings.values.token_info) {
                backoff = 0;
                await sleep(60 * 1000);
                continue;
            }
            try {
                await this.ensureWildcardCertificate();
                backoff = 0;
                await sleep(6 * 60 * 60 * 1000);
            }
            catch (e) {
                backoff = backoff ? Math.min(backoff * 2, 6 * 60 * 60 * 1000) : 60 * 1000;
                await sleep(backoff);
            }
        }
    }

    ensureWildcardCertificate() {
        if (this.wildcardCertificatePromise)
            return this.wildcardCertificatePromise;
        this.wildcardCertificatePromise = this.refreshWildcardCertificate().finally(() => {
            this.wildcardCertificatePromise = undefined;
        });
        return this.wildcardCertificatePromise;
    }

    private async refreshWildcardCertificate() {
        const token = this.storageSettings.values.token_info;
        if (!token)
            return;

        try {
            await this.proxyReady;
            const current = this.storageSettings.values.certificate;
            const result = await ensureWildcardCertificate({
                server: SCRYPTED_SERVER,
                token,
                storedCertificate: current,
                log: message => this.console.log(message),
            });
            this.clientDomain = result.domain;

            let changed = false;
            if (result.renewed || !current?.acme || current.domain !== result.domain || current?.serviceKey !== result.serviceKey || current?.certificate !== result.certificate) {
                const certificate = {
                    serviceKey: result.serviceKey,
                    certificate: result.certificate,
                    acme: true,
                    domain: result.domain,
                    domains: result.domains,
                    notAfter: result.notAfter,
                };
                this.secureServer?.setSecureContext({
                    key: certificate.serviceKey,
                    cert: certificate.certificate,
                });
                this.storageSettings.values.certificate = certificate;
                this.onDeviceEvent(ScryptedInterface.Settings, undefined);
                changed = true;
            }

            const info = inspectCertificate(result.certificate);
            if (info?.fingerprint && this.loggedCertificateFingerprint !== info.fingerprint) {
                this.loggedCertificateFingerprint = info.fingerprint;
                this.console.log('Scrypted Cloud wildcard certificate in use', JSON.stringify({
                    renewed: result.renewed,
                    changed,
                    selfSigned: info.selfSigned,
                    valid: info.valid,
                    domains: info.domains,
                    notBefore: info.notBefore,
                    notAfter: info.notAfter,
                    issuer: info.issuer,
                    subject: info.subject,
                    fingerprint: info.fingerprint,
                }));
            }
        }
        catch (e) {
            this.console.error('Scrypted Cloud wildcard certificate error', e);
            throw e;
        }
    }

    scheduleRefreshPortForward() {
        if (this.reregisterTimer)
            return;
        this.reregisterTimer = setTimeout(() => {
            this.reregisterTimer = undefined;
            this.refreshPortForward();
        }, 1000);
    }

    async getCachedRegistrationId() {
        return this.manager.currentRegistrationId || this.storageSettings.values.lastPersistedRegistrationId;
    }

    async updatePortForward(upnpPort: number) {
        this.storageSettings.values.upnpPort = upnpPort;

        // scrypted cloud will replace localhost with requesting ip.
        let ip: string;
        if (this.storageSettings.values.forwardingMode === 'Custom Domain') {
            ip = this.storageSettings.values.hostname?.toString();
            if (!ip)
                throw new Error('Hostname is required for port Custom Domain setup.');
        }
        else if (this.storageSettings.values.duckDnsHostname && this.storageSettings.values.duckDnsToken) {
            try {
                const url = new URL('https://www.duckdns.org/update');
                url.searchParams.set('domains', this.storageSettings.values.duckDnsHostname);
                url.searchParams.set('token', this.storageSettings.values.duckDnsToken);
                await httpFetch({
                    url: url.toString(),
                });
            }
            catch (e) {
                this.console.error('Duck DNS Erorr', e);
                throw new Error('Duck DNS Error. See Console Logs.');
            }

            try {
                throw new Error('not implemented');
                // const pems = await registerDuckDns(this.storageSettings.values.duckDnsHostname, this.storageSettings.values.duckDnsToken);
                // this.storageSettings.values.duckDnsCertValid = true;
                // const certificate = this.storageSettings.values.certificate;
                // const chain = pems.cert.trim() + '\n' + pems.chain.trim();
                // if (certificate.certificate !== chain || certificate.serviceKey !== pems.privkey) {
                //     certificate.certificate = chain;
                //     certificate.serviceKey = pems.privkey;
                //     this.storageSettings.values.certificate = certificate;
                //     deviceManager.requestRestart();
                // }
            }
            catch (e) {
                this.console.error("Let's Encrypt Error", e);
                throw new Error("Let's Encrypt Error. See Console Logs.");
            }

            ip = this.storageSettings.values.duckDnsHostname;
        }
        else {
            const needExternalIp = !this.cloudflareTunnelHost
                || this.storageSettings.values.forwardingMode === 'UPNP'
                || this.storageSettings.values.forwardingMode === 'Router Forward';
            if (needExternalIp) {
                try {
                    ip = (await httpFetch({
                        url: `https://${SCRYPTED_SERVER}/_punch/ip`,
                        responseType: 'json',
                        timeout: registrationTimeout,
                    })).body.ip;
                    if (typeof ip === 'string' && net.isIP(ip) && this.storageSettings.values.externalIp !== ip) {
                        this.storageSettings.values.externalIp = ip;
                        this.onDeviceEvent(ScryptedInterface.Settings, undefined);
                    }
                }
                catch (e) {
                    this.console.warn('Scrypted Cloud IP lookup failed', e.message);
                    if (!this.cloudflareTunnelHost)
                        return;
                }
            }

            if (this.cloudflareTunnelHost)
                ip = this.cloudflareTunnelHost
        }

        if (this.storageSettings.values.forwardingMode === 'Custom Domain' || this.cloudflareTunnelHost)
            upnpPort = 443;

        this.console.log(`Scrypted Cloud routing to https://${ip}:${upnpPort}`);

        // A direct port can change independently of Cloudflare. Default mode sends no direct port.
        const registrationPort = this.getAuthority().port ?? upnpPort;
        if (this.storageSettings.values.lastPersistedUpnpPort !== registrationPort || ip !== this.storageSettings.values.lastPersistedIp) {
            this.console.log('Registering IP and Port', ip, registrationPort);

            const data = await this.sendRegistrationId(await this.getCachedRegistrationId());
            if (!data?.success)
                return;
            if (ip !== 'localhost' && ip !== data.ip_address && ip !== this.cloudflareTunnelHost) {
                this.log.a(`Scrypted Cloud could not verify the IP Address of your custom domain ${this.storageSettings.values.hostname}.`);
            }
            this.storageSettings.values.lastPersistedIp = ip;
            this.storageSettings.values.lastPersistedUpnpPort = registrationPort;
        }
    }

    async testPortForward() {
        try {
            if (this.portForwardingDisabled)
                throw new Error('Port forwarding is disabled.');

            const pluginPath = await endpointManager.getPath(undefined, {
                public: true,
            });
            const url = new URL(`https://${SCRYPTED_SERVER}/_punch/curl`);
            let { port, hostname } = this.getAuthority();
            // scrypted cloud will replace localhost with requesting ip
            if (!hostname)
                hostname = 'localhost';
            url.searchParams.set('url', `https://${hostname}:${port}${pluginPath}/testPortForward`);
            const response = await httpFetch({
                url: url.toString(),
                responseType: 'json',
            });
            this.console.log('test data:', response.body);
            if (response.body.error)
                throw new Error(response.body.error);
            if (response.body.data !== this.randomBytes)
                throw new Error('Server received data that did not match this server.');
            this.log.a("Port Forward Test Succeeded.");
        }
        catch (e) {
            this.console.error('port forward test failed', e);
            this.log.a(`Port Forward Test Failed: ${e}`);
        }
    }

    async refreshPortForward() {
        let { upnpPort } = this.storageSettings.values;

        if (!upnpPort)
            upnpPort = Math.round(Math.random() * 20000 + 40000);

        if (this.portForwardingDisabled) {
            this.updatePortForward(upnpPort);
            return;
        }

        if (upnpPort === 443) {
            this.upnpStatus = 'Error: Port 443 Not Allowed';
            const err = 'Scrypted Cloud does not allow usage of port 443. Use a custom domain with a SSL terminating reverse proxy.';
            this.log.a(err);
            this.console.error(err);
            this.onDeviceEvent(ScryptedInterface.Settings, undefined);
            return;
        }

        if (this.storageSettings.values.forwardingMode === 'Router Forward')
            return this.updatePortForward(upnpPort);

        if (this.storageSettings.values.forwardingMode === 'Custom Domain')
            return this.updatePortForward(this.storageSettings.values.upnpPort);

        const [localAddress] = await endpointManager.getLocalAddresses() || [];
        if (!localAddress) {
            this.log.a('UPNP Port Reservation failed. Scrypted Server Address is not configured in system Settings.');
            return;
        }

        this.upnpClient.portMapping({
            public: {
                port: upnpPort,
            },
            private: {
                host: localAddress,
                port: this.storageSettings.values.securePort,
            },
            ttl: 1800,
        }, async err => {

            this.upnpClient.getMappings(function (err, results) {
                console.log('current upnp mappings', results);
            });

            if (err) {
                this.console.error('UPNP failed', err);
                this.upnpStatus = 'Error: See Console';
                this.onDeviceEvent(ScryptedInterface.Settings, undefined);
                this.log.a('UPNP Port Reservation failed. Enable UPNP on your router, set up port forwarding, or disable Port Forwarding Mode in the Scrypted Cloud Plugin to suppress this error.');
                return;
            }

            this.upnpStatus = 'Active';
            this.onDeviceEvent(ScryptedInterface.Settings, undefined);

            await this.updatePortForward(upnpPort);
        });
    }

    async whitelist(localUrl: string, ttl: number, baseUrl: string): Promise<Buffer> {
        const local = new URL(localUrl);

        if (this.getSSLHostname()) {
            return Buffer.from(`${baseUrl}${local.pathname}`);
        }

        if (this.whitelisted.has(local.pathname)) {
            return Buffer.from(this.whitelisted.get(local.pathname));
        }

        const { token_info } = this.storageSettings.values;
        if (!token_info)
            throw new Error('@scrypted/cloud is not logged in.');
        const q = qsstringify({
            scope: local.pathname,
            serverId: this.storageSettings.values.serverId,
            ttl,
        });
        const scope = await httpFetch({
            url: `https://${this.getHostname()}/_punch/scope?${q}`,
            headers: {
                Authorization: `Bearer ${token_info}`
            },
            responseType: 'json',
        })

        const { userToken, userTokenSignature } = scope.body;
        const tokens = qsstringify({
            user_token: userToken,
        });

        const url = `${baseUrl}${local.pathname}?${tokens}`;
        this.whitelisted.set(local.pathname, url);
        return Buffer.from(url);
    }

    async updateCors() {
        try {
            endpointManager.setAccessControlAllowOrigin({
                origins: [
                    'https://manage.scrypted.app',
                    `https://${SCRYPTED_SERVER}`,
                    ...this.storageSettings.values.additionalCorsOrigins,
                ],
            });
        }
        catch (e) {
            this.console.error('error updating cors, is your scrypted server up to date?', e);
        }
    }

    async updateExternalAddresses() {
        const addresses = await systemManager.getComponent('addresses');
        const cloudAddresses: string[] = [];
        if (this.storageSettings.values.hostname)
            cloudAddresses.push(`https://${this.storageSettings.values.hostname}`);
        if (this.cloudflareTunnel)
            cloudAddresses.push(this.cloudflareTunnel);

        await addresses.setExternalAddresses('@scrypted/cloud', cloudAddresses);

        await this.updatePortForward(this.storageSettings.values.upnpPort);
    }

    getAuthority() {
        if (this.portForwardingDisabled)
            return {};

        const { forwardingMode } = this.storageSettings.values;

        const upnp_port = forwardingMode === 'Custom Domain' ? 443 : this.storageSettings.values.upnpPort;
        const hostname = forwardingMode === 'Custom Domain'
            ? this.storageSettings.values.hostname
            : this.storageSettings.values.duckDnsToken && this.storageSettings.values.duckDnsHostname;

        if (upnp_port === 443 && !hostname) {
            const error = forwardingMode === 'Custom Domain'
                ? 'Hostname is required for port Custom Domain setup.'
                : 'Port 443 requires Custom Domain configuration.';
            this.log.a(error);
            throw new Error(error);
        }

        if (!hostname) {
            return {
                port: upnp_port,
            };
        }

        return {
            port: upnp_port,
            hostname,
        }
    }

    async sendRegistrationId(registration_id: string, force?: boolean) {
        const authority = this.getAuthority();

        const q = qsstringify({
            ...authority,
            cloudflare_hostname: this.cloudflareTunnelHost,
            registration_id,
            server_id: this.storageSettings.values.serverId,
            server_name: this.storageSettings.values.serverName,
            sender_id: DEFAULT_SENDER_ID,
            registration_secret: this.storageSettings.values.registrationSecret,
            force: force ? 'true' : '',
        });

        if (!this.storageSettings.values.connectHomeScryptedApp) {
            return {
                error: `Scrypted Cloud connection to ${SCRYPTED_SERVER} is disabled.`,
            };
        }

        const { token_info } = this.storageSettings.values;
        if (!token_info) {
            const error = `Login to the Scrypted Cloud plugin to reach this server from the cloud, or disable this alert in the Scrypted Cloud plugin Connection settings.`;
            this.log.a(error);
            return {
                error,
            };
        }
        try {
            const response = await httpFetch({
                url: `https://${SCRYPTED_SERVER}/_punch/register?${q}`,
                headers: {
                    Authorization: `Bearer ${token_info}`
                },
                responseType: 'json',
                timeout: registrationTimeout,
            })
            const error = response.body?.error;
            if (error) {
                this.console.log('registration error', response.body);
                this.log.a(error);
                return response.body;
            }

            this.console.log('registered', response.body);
            this.storageSettings.values.lastPersistedRegistrationId = registration_id;
            const ipAddress = response.body?.ip_address;
            if (typeof ipAddress === 'string' && net.isIP(ipAddress) && this.storageSettings.values.externalIp !== ipAddress) {
                this.storageSettings.values.externalIp = ipAddress;
                this.onDeviceEvent(ScryptedInterface.Settings, undefined);
            }
            return response.body;
        }
        catch (e) {
            return {
                error: e.toString(),
            };
        }
    }

    async onRequest(request: HttpRequest, response: HttpResponse): Promise<void> {
        if (request.url.endsWith('/testPortForward')) {
            response.send(this.randomBytes);
            return;
        }

        response.send('', {
            headers: {
                'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
                'Access-Control-Allow-Origin': request.headers?.origin,
                'Access-Control-Allow-Headers': 'Content-Type, Authorization, Content-Length, X-Requested-With'
            },
        });

        if (request.method.toLowerCase() === 'options')
            return;

        const cm = await this.getCloudMessagePath();
        const { url } = request;
        if (url.startsWith(cm)) {
            const endpoint = url.substring(cm.length + 1);
            request.rootPath = '/';
            this.deliverPush(endpoint, request);
        }
    }

    async releaseDevice(id: string, nativeId: string): Promise<void> {
    }

    getSSLHostname() {
        const validDomain = (this.storageSettings.values.forwardingMode === 'Custom Domain' && this.storageSettings.values.hostname)
            || (this.storageSettings.values.cloudflaredTunnelToken && this.cloudflareTunnelHost)
            || (this.storageSettings.values.cloudflaredTunnelCredentials && this.cloudflareTunnelHost)
            || (this.storageSettings.values.duckDnsCertValid && this.storageSettings.values.duckDnsHostname && this.storageSettings.values.upnpPort && `${this.storageSettings.values.duckDnsHostname}:${this.storageSettings.values.upnpPort}`);
        return validDomain;
    }

    getHostname() {
        return this.getSSLHostname() || SCRYPTED_SERVER;
    }

    private async refreshLocalAddresses() {
        let addresses: string[];
        try {
            addresses = await endpointManager.getLocalAddresses();
        }
        catch (e) {
        }
        if (!addresses?.length)
            addresses = getUsableNetworkAddresses();
        this.localAddresses = addresses.filter(address => net.isIP(address) !== 0);
    }

    private getWildcardCertificateDomain() {
        const certificate = this.storageSettings.values.certificate;
        if (!certificate?.acme || !certificate.certificate)
            return;
        const info = inspectCertificate(certificate.certificate);
        if (!info?.valid || info.selfSigned)
            return;
        return this.clientDomain
            || certificate.domain
            || certificate.domains?.find((domain: string) => !domain.startsWith('*.'))
            || info.domains.find((domain: string) => !domain.startsWith('*.'));
    }

    private getInferredDirectHost() {
        const { forwardingMode, upnpPort, externalIp, lastPersistedIp } = this.storageSettings.values;
        if (forwardingMode !== 'UPNP' && forwardingMode !== 'Router Forward')
            return;
        if (!upnpPort)
            return;
        const ip = externalIp || (typeof lastPersistedIp === 'string' && net.isIP(lastPersistedIp) ? lastPersistedIp : undefined);
        if (!ip)
            return;
        const label = encodeIpLabel(ip);
        if (!label)
            return;
        return {
            ip,
            label,
            port: upnpPort,
        };
    }

    getDirectAddresses() {
        const domain = this.getWildcardCertificateDomain();
        if (!domain)
            return [];
        const inferred = this.getInferredDirectHost();
        if (!inferred)
            return [];
        return [formatHttpsUrl(`${inferred.label}.${domain}`, inferred.port)];
    }

    private getWildcardDirectAddress(directAddress: string) {
        const domain = this.getWildcardCertificateDomain();
        if (!domain)
            return;
        try {
            const url = new URL(directAddress);
            const label = encodeIpLabel(url.hostname.replace(/^\[|\]$/g, ''));
            if (!label)
                return;
            const port = url.port ? `:${url.port}` : '';
            return `https://${label}.${domain}${port}`;
        }
        catch (e) {
        }
    }

    getDirectAddressHeader(directAddress?: string) {
        const addresses = new Set<string>();
        const rawAddresses = (directAddress || '')
            .split(',')
            .map(address => address.trim())
            .filter(Boolean);

        if (rawAddresses.length) {
            for (const raw of rawAddresses) {
                const wildcard = this.getWildcardDirectAddress(raw);
                if (wildcard)
                    addresses.add(wildcard);
                addresses.add(raw);
            }
        }
        else {
            const domain = this.getWildcardCertificateDomain();
            const inferred = this.getInferredDirectHost();
            if (domain && inferred) {
                addresses.add(formatHttpsUrl(`${inferred.label}.${domain}`, inferred.port));
                addresses.add(formatHttpsHost(inferred.ip, inferred.port));
            }
        }

        if (addresses.size)
            return [...addresses].join(', ');
    }

    getLocalDirectLocalAddresses() {
        const domain = this.getWildcardCertificateDomain();
        if (!domain)
            return [];
        const port = this.storageSettings.values.securePort;
        if (!port)
            return [];
        const addresses = new Set<string>();
        for (const localAddress of this.localAddresses.length ? this.localAddresses : getUsableNetworkAddresses()) {
            const family = net.isIP(localAddress);
            let label: string;
            if (family === 4) {
                label = localAddress.replace(/\./g, '-');
            }
            else if (family === 6) {
                if (localAddress.toLowerCase().startsWith('fe80:') || localAddress.toLowerCase().startsWith('::ffff:'))
                    continue;
                label = encodeIpv6Label(localAddress);
            }
            if (!label)
                continue;
            addresses.add(formatHttpsUrl(`${label}.${domain}`, port));
        }
        return [...addresses];
    }

    getLocalDirectLocalAddress() {
        const addresses = this.getLocalDirectLocalAddresses();
        if (!addresses.length)
            return;
        return addresses.join(', ');
    }

    async convertMedia(data: string | Buffer | any, fromMimeType: string, toMimeType: string, options?: MediaObjectOptions): Promise<MediaObject | Buffer | any> {
        if (toMimeType.startsWith(ScryptedMimeTypes.Url) && fromMimeType.startsWith(ScryptedMimeTypes.LocalUrl)) {
            // if cloudflare is enabled and the plugin isn't set up as a custom domain, try to use the cloudflare url for
            // short lived urls.
            if (this.cloudflareTunnel && this.storageSettings.values.forwardingMode !== 'Custom Domain') {
                const params = new URLSearchParams(toMimeType.split(';')[1] || '');
                if (params.get('short-lived') === 'true') {
                    const u = new URL(data.toString(), this.cloudflareTunnel);
                    u.host = this.cloudflareTunnelHost;
                    u.port = '';
                    return Buffer.from(u.toString());
                }
            }
            return this.whitelist(data.toString(), 10 * 365 * 24 * 60 * 60 * 1000, `https://${this.getHostname()}`);
        }
        else if (toMimeType.startsWith(ScryptedMimeTypes.Url) && fromMimeType.startsWith(ScryptedMimeTypes.PushEndpoint)) {
            const validDomain = this.getSSLHostname();
            if (validDomain)
                return Buffer.from(`https://${validDomain}${await this.getCloudMessagePath()}/${data}`);

            const url = `http://127.0.0.1/push/${data}`;
            return this.whitelist(url, 10 * 365 * 24 * 60 * 60 * 1000, `https://${this.getHostname()}${SCRYPTED_CLOUD_MESSAGE_PATH}`);
        }
        else if (toMimeType === ScryptedMimeTypes.ServerId) {
            return this.storageSettings.values.serverId;
        }

        throw new Error('unsupported cloud url conversion');
    }

    async getSettings(): Promise<Setting[]> {
        return this.storageSettings.getSettings();
    }

    async putSetting(key: string, value: string | number | boolean) {
        this.storageSettings.putSetting(key, value);
        this.updateCors();
    }

    async getCloudMessagePath() {
        const url = new URL(await endpointManager.getPublicLocalEndpoint());
        return path.join(url.pathname, this.storageSettings.values.cloudMessageToken);
    }

    async deliverPush(endpoint: string, request: HttpRequest) {
        const handler = systemManager.getDeviceById<PushHandler>(endpoint);
        if (!handler) {
            this.console.error('device not found for push event to', endpoint);
            return;
        }
        if (!handler.interfaces.includes(ScryptedInterface.PushHandler)) {
            this.console.error('device not a push handler', endpoint);
            return;
        }

        return handler.onPush(request);
    }

    async getOauthUrl(): Promise<string> {
        const authority = this.getAuthority();

        // The login callback is a top level navigation, so the admin's session cookie alone
        // does not prove that the login was started from this server (login CSRF). Mint a
        // short lived, single use nonce and require it to be echoed back on the callback.
        // It is carried in the redirect_uri path because home.scrypted.app does not echo a
        // state parameter back on the cloud login callback.
        const nonce = crypto.randomBytes(32).toString('base64url');
        this.cloudLoginNonces.add(nonce);
        setTimeout(() => this.cloudLoginNonces.delete(nonce), 10 * 60 * 1000).unref();

        const args = qsstringify({
            ...authority,

            registration_id: await this.getCachedRegistrationId() || 'undefined',
            cloudflare_hostname: this.cloudflareTunnelHost,
            registration_secret: this.storageSettings.values.registrationSecret,
            server_id: this.storageSettings.values.serverId,
            server_name: this.storageSettings.values.serverName,
            sender_id: DEFAULT_SENDER_ID,
            redirect_uri: `https://${SCRYPTED_SERVER}/web/oauth/callback/${nonce}`,
        })
        return `https://${SCRYPTED_SERVER}/_punch/login?${args}`;
        // this is disabled because we can't assume that custom domains will implement this oauth endpoint.
        // return `https://${this.getHostname()}/_punch/login?${args}`
    }

    async onOauthCallback(callbackUrl: string) {
    }

    async setupProxyServer() {
        // TODO: 1/25/2023 change this to getInsecurePublicLocalEndpoint to avoid double crypto
        const secure = false;
        const ep = secure ? await endpointManager.getPublicLocalEndpoint() : await endpointManager.getInsecurePublicLocalEndpoint();
        const httpTarget = new URL(ep);
        httpTarget.hostname = '127.0.0.1';
        httpTarget.pathname = '';
        const wsTarget = new URL(httpTarget);
        wsTarget.protocol = secure ? 'wss' : 'ws';
        const googleHomeTarget = new URL(httpTarget);
        googleHomeTarget.pathname = '/endpoint/@scrypted/google-home/public/';
        const alexaTarget = new URL(httpTarget);
        alexaTarget.pathname = '/endpoint/@scrypted/alexa/public/';

        const headers = {
            'X-Forwarded-Proto': 'https',
        };

        const handler = async (req: http.IncomingMessage, res: http.ServerResponse) => {
            this.console.log(req.socket?.remoteAddress, req.url);

            const url = new URL(req.url, 'https://localhost');
            if (url.pathname.startsWith('/web/oauth/callback') && url.search) {
                const query = qsparse(url.searchParams);
                if (!query.callback_url && query.token_info && query.user_info) {
                    const nonce = url.pathname.startsWith('/web/oauth/callback/')
                        ? url.pathname.substring('/web/oauth/callback/'.length)
                        : undefined;
                    if (!nonce || !this.cloudLoginNonces.delete(nonce)) {
                        this.console.warn('rejected cloud login callback with a missing or invalid nonce', req.socket?.remoteAddress);
                        res.writeHead(401);
                        res.end();
                        return;
                    }
                    this.storageSettings.values.token_info = query.token_info;
                    this.storageSettings.values.lastPersistedRegistrationId = await this.getCachedRegistrationId();
                    this.ensureWildcardCertificate().catch(() => { });
                    res.setHeader('Location', `https://${this.getHostname()}/endpoint/@scrypted/core/public/`);
                    res.writeHead(302);
                    res.end();
                    return;
                }
                else {
                    this.oauthCallback(req, res);
                    return;
                }
            }
            else if (url.pathname === '/_punch/callback') {
                const query = qsparse(url.searchParams);
                if (query.registration_secret === this.storageSettings.values.registrationSecret) {
                    res.writeHead(200);
                    this.serverCallback(port);
                }
                else {
                    res.writeHead(401);
                }
                res.end();
            }
            else if (url.pathname === '/_punch/cloudflared_callback') {
                res.writeHead(200);
                res.write(this.healthCheckToken);
                res.end();
                return;
            }
            else if (url.pathname === '/web/') {
                const validDomain = this.getSSLHostname();
                if (validDomain) {
                    res.setHeader('Location', `https://${validDomain}/endpoint/@scrypted/core/public/`);
                }
                else {
                    res.setHeader('Location', '/endpoint/@scrypted/core/public/');
                }
                res.writeHead(302);
                res.end();
                return;
            }
            else if (url.pathname === '/web/component/home/endpoint') {
                this.proxy.web(req, res, {
                    target: googleHomeTarget.toString(),
                    ignorePath: true,
                    secure: false,
                });
                return;
            }
            else if (url.pathname === '/web/component/alexa/endpoint') {
                this.proxy.web(req, res, {
                    target: alexaTarget.toString(),
                    ignorePath: true,
                    secure: false,
                });
                return;
            }

            if (url.pathname === '/login')
                await this.refreshLocalAddresses();
            this.proxy.web(req, res, { headers }, (err) => console.error(err));
        }

        const wsHandler = (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
            this.console.log(req.socket?.remoteAddress, req.url);
            this.proxy.ws(req, socket, head, { target: wsTarget.toString(), ws: true, secure: false, headers }, (err) => console.error(err))
        };

        this.server = http.createServer(handler);
        this.server.keepAliveTimeout = 0;
        this.server.on('upgrade', wsHandler);
        // this can be localhost because this is a server initiated loopback proxy through the tunnel
        this.server.listen(0, '127.0.0.1');
        await once(this.server, 'listening');
        const port = (this.server.address() as any).port;
        this.console.log('scrypted cloud server listening on', port);

        this.storageSettings.settings.cloudflareEnabled.onPut = (oldValue) => {
            const enabled = this.storageSettings.values.cloudflareEnabled;
            if (oldValue === enabled)
                return;
            if (enabled)
                this.startCloudflared(port);
            else
                this.requestCloudflaredStop();
        };

        const agent = new http.Agent({ maxSockets: Number.MAX_VALUE, keepAlive: true });
        this.proxy = HttpProxy.createProxy({
            agent,
            target: httpTarget,
            secure: false,
        });
        this.proxy.on('error', () => { });
        this.proxy.on('proxyRes', (res, req) => {
            res.headers['X-Scrypted-Cloud'] = req.headers['x-scrypted-cloud'];
            let domain = this.cloudflareTunnel;
            if (!domain && this.storageSettings.values.forwardingMode === 'Custom Domain' && this.storageSettings.values.hostname)
                domain = `https://${this.storageSettings.values.hostname}`;
            res.headers['X-Scrypted-Cloud-Address'] = domain;
            if ((req.method === 'GET' || req.method === 'POST') && new URL(req.url || '/', 'https://localhost').pathname === '/login' && res.statusCode === 200) {
                res.headers['X-Scrypted-Direct-Address'] = this.getDirectAddressHeader(req.headers['x-scrypted-direct-address'] as string);
                res.headers['X-Scrypted-Server-Id'] = this.storageSettings.values.serverId;
                const localAddress = this.getLocalDirectLocalAddress();
                if (localAddress)
                    res.headers['X-Scrypted-Direct-Local-Address'] = localAddress;
            }
            res.headers['Access-Control-Expose-Headers'] = 'X-Scrypted-Cloud, X-Scrypted-Direct-Address, X-Scrypted-Direct-Local-Address, X-Scrypted-Cloud-Address, X-Scrypted-Server-Id';
        });

        let backoff = 0;
        this.manager.on('message', async (message) => {
            if (message.type === 'cloudmessage') {
                try {
                    const payload = JSON.parse(message.request) as HttpRequest;
                    if (!payload.rootPath?.startsWith('/push/'))
                        return;
                    const endpoint = payload.rootPath.replace('/push/', '');
                    payload.rootPath = '/';
                    await this.deliverPush(endpoint, payload);
                }
                catch (e) {
                    this.console.error('cloudmessage error', e);
                }
            }
            else if (message.type === 'callback') {
                // queued push messages will be spammed on startup, ignore them.
                if (Date.now() < backoff + 5000)
                    return;
                backoff = Date.now();
                this.serverCallback(port);
            }
        });

        this.startCloudflared(port);

        while (true) {
            try {
                this.secureServer = https.createServer({
                    key: this.storageSettings.values.certificate.serviceKey,
                    cert: this.storageSettings.values.certificate.certificate,
                }, handler);
                this.secureServer.on('upgrade', wsHandler);

                // this.storageSettings.values.securePort is the direct connection port for the secure server

                // in lxc docker, try to use 443 first if the securePort has never been set.
                if (process.env.SCRYPTED_INSTALL_ENVIRONMENT === 'lxc-docker' && !this.storageSettings.values.securePort) {
                    try {
                        this.secureServer.listen(443);
                        await once(this.secureServer, 'listening');
                        this.storageSettings.values.securePort = (this.secureServer.address() as any).port;
                        break;
                    }
                    catch (e) {
                    }
                }

                this.secureServer.listen(this.storageSettings.values.securePort);
                await once(this.secureServer, 'listening');
                this.storageSettings.values.securePort = (this.secureServer.address() as any).port;
                break;

            }
            catch (e) {
                this.console.log('error starting secure server. retrying.', e);
                await sleep(60000);
            }
        }
    }

    serverCallback(port: number) {
        const random = Math.random().toString(36).substring(2);
        this.console.log('scrypted server requested a connection:', random);

        this.ensureReverseConnections();

        const client = tls.connect(SCRYPTED_TUNNEL_PORT, SCRYPTED_TUNNEL_SERVER, {
            servername: net.isIP(SCRYPTED_TUNNEL_SERVER) ? undefined : SCRYPTED_TUNNEL_SERVER,
            ALPNProtocols: ['h2'],
        });
        client.on('error', e => {
            this.console.error('scrypted server connection error', e);
        });
        client.on('close', () => this.console.log('scrypted server connection ended:', random));
        // Wait for the identifier line to flush before starting HTTP/2 writes on
        // the TLS socket.
        client.write(this.serverIdentifier + '\n', (err) => {
            if (err || client.destroyed)
                return;
            createH2ServerCarrier(client, port, () => this.ensureReverseConnections());
        });
    }

    private requestCloudflaredStop() {
        if (!this.cloudflared)
            return;
        // A settings change should restart immediately. A kill triggered by
        // cloudflared reporting a startup failure still needs backoff.
        this.cloudflared.stopRequested = true;
        this.cloudflared.child.kill();
    }

    private async runCloudflared(child: ChildProcess, tunnelUrl: string, url: string | Promise<string>, tunnel?: cloudflared.Tunnel) {
        // Keep the child reachable even while waiting for its tunnel URL.
        const exited = new Promise<void>(resolve => {
            child.once('exit', () => resolve());
            child.on('error', error => {
                this.console.error('cloudflared process error', error);
                if (!child.pid)
                    resolve();
            });
        });
        this.cloudflared = { child, exited, stopRequested: false };
        if (!this.storageSettings.values.cloudflareEnabled) {
            this.requestCloudflaredStop();
            return;
        }

        const ready = await waitForTunnelReady(child, exited, url, tunnel);
        if (this.cloudflared.stopRequested || !this.storageSettings.values.cloudflareEnabled)
            return;
        if (!ready || child.killed || child.exitCode !== null || child.signalCode !== null)
            throw new Error(`cloudflared exited before establishing a tunnel (code=${child.exitCode}, signal=${child.signalCode})`);

        const { address, connectedAt } = ready;
        this.cloudflareTunnel = address;
        this.updateExternalAddresses();
        this.console.log(`cloudflare url mapped ${address} to ${tunnelUrl}`);
        this.startHealthCheck(child);
        await exited;
        if (this.cloudflared.stopRequested || !this.storageSettings.values.cloudflareEnabled)
            return;

        // Keep consecutive short-lived connections in the same backoff cycle.
        const connectedMs = Math.floor(performance.now() - connectedAt);
        if (connectedMs < 60_000)
            throw new Error(`cloudflared exited after only ${connectedMs} ms connected (code=${child.exitCode}, signal=${child.signalCode})`);
        this.console.warn('cloudflared exited after connecting', { connectedMs, code: child.exitCode, signal: child.signalCode });
    }

    private async stopCloudflared() {
        if (!this.cloudflared)
            return;
        clearInterval(this.healthCheckInterval);
        this.healthCheckInterval = undefined;
        const { child, exited } = this.cloudflared;
        if (!child.killed && child.exitCode === null && child.signalCode === null)
            child.kill();
        await exited;
        this.cloudflared = undefined;
        // Withdraw a published address before sleeping between attempts.
        if (this.cloudflareTunnel) {
            this.cloudflareTunnel = undefined;
            this.updateExternalAddresses();
        }
    }

    private async startCloudflared(quickTunnelPort: number) {
        // A retiring child still belongs to this loop. A rapid re-enable will
        // be picked up on the next iteration after the child has exited.
        if (this.cloudflaredRunning)
            return;

        this.cloudflaredRunning = true;
        do {
            try {
                if (!this.storageSettings.values.cloudflareEnabled) {
                    this.console.log('cloudflared is disabled.');
                    this.updateExternalAddresses();
                    continue;
                }

                this.console.log('starting cloudflared');
                await backOff(async () => {
                    if (!this.storageSettings.values.cloudflareEnabled)
                        return;
                    const { cloudflareD, bin } = await installCloudflared();
                    if (!this.storageSettings.values.cloudflareEnabled)
                        return;
                    execFile(bin, ['-v'], (error, stdout, stderr) => {
                        if (error)
                            this.console.error('cloudflared version check failed', error);
                        else
                            this.console.log((stdout || stderr).trim());
                    });

                    if (this.storageSettings.values.cloudflaredTunnelCredentials && this.storageSettings.values.cloudflaredTunnelCustomDomain) {
                        const tunnelUrl = `http://127.0.0.1:${quickTunnelPort}`;
                        const url = `https://${this.storageSettings.values.cloudflaredTunnelCustomDomain}`;
                        const child = await runLocallyManagedTunnel(this.storageSettings.values.cloudflaredTunnelCredentials, tunnelUrl, cloudflareD, bin);
                        return this.runCloudflared(child, tunnelUrl, url);
                    }

                    // npm cloudflared package kinda sucks.
                    process.chdir(cloudflareD);

                    let tunnelUrl: string;
                    let cloudflareTunnel: cloudflared.Tunnel;
                    if (this.storageSettings.values.cloudflaredTunnelToken) {
                        this.log.a('Cloudflare tunnel tokens are no longer supported. Please use the new Cloudflare Tunnel Custom Domain option.');
                        tunnelUrl = `https://127.0.0.1:${this.storageSettings.values.securePort}`;
                        cloudflareTunnel = cloudflared.Tunnel.withToken(this.storageSettings.values.cloudflaredTunnelToken);
                    }
                    else {
                        tunnelUrl = `http://127.0.0.1:${quickTunnelPort}`;
                        cloudflareTunnel = cloudflared.Tunnel.quick(tunnelUrl);
                    }

                    cloudflareTunnel.on('error', e => this.console.error('cloudflared tunnel error', e));

                    // if error messages are detected after 10 minutes from tunnel attempt start,
                    // kill the tunnel.
                    const tenMinutesMs = 10 * 60 * 1000;
                    const tunnelStart = Date.now();
                    const deferred = new Deferred<string>();

                    const onUrl = (url: string) => {
                        // The wrapper also emits the API URL from quick tunnel error messages.
                        if (url === 'https://api.trycloudflare.com')
                            return;
                        cloudflareTunnel.off('url', onUrl);
                        deferred.resolve(url);
                    };
                    cloudflareTunnel.on('url', onUrl);

                    const processData = (string: string) => {
                        const lines = string.split('\n');
                        for (const line of lines) {
                            if ((line.includes('Unregistered tunnel connection')
                                || line.includes('Connection terminated error')
                                || line.includes('Register tunnel error')
                                || line.includes('Failed to serve tunnel')
                                || line.includes('Failed to get tunnel'))
                                && (deferred.finished || Date.now() - tunnelStart > tenMinutesMs)) {
                                this.console.warn('Cloudflare registration failure detected. Terminating.');
                                cloudflareTunnel.process.kill();
                            }
                            const match = /config=(".*?}")/gm.exec(line)
                            if (match) {
                                const json = match[1];
                                this.console.log(json);
                                try {
                                    // the config is already json stringified and needs to be double parsed.
                                    // '2023-09-02T21:18:10Z INF Updated to new configuration config="{\"ingress\":[{\"hostname\":\"tunneltest.example.com\", \"originRequest\":{\"noTLSVerify\":true}, \"service\":\"https://localhost:52960\"}, {\"service\":\"http_status:404\"}], \"warp-routing\":{\"enabled\":false}}" version=6'
                                    const parsed = JSON.parse(JSON.parse(json));
                                    const hostname = parsed.ingress?.[0]?.hostname;
                                    if (!hostname)
                                        deferred.resolve(undefined)
                                    else
                                        deferred.resolve(`https://${hostname}`)
                                }
                                catch (e) {
                                    this.console.error("Error parsing config", e);
                                }
                            }
                        }
                    };

                    cloudflareTunnel.process.stdout.on('data', data => {
                        const d = data.toString();
                        this.console.log(d);
                        processData(d);
                    });
                    cloudflareTunnel.process.stderr.on('data', data => {
                        const d = data.toString();
                        this.console.error(d);
                        processData(d);
                    });

                    return this.runCloudflared(cloudflareTunnel.process, tunnelUrl, deferred.promise, cloudflareTunnel);
                }, {
                    startingDelay: 60000,
                    timeMultiple: 1.2,
                    numOfAttempts: 1000,
                    maxDelay: 300000,
                    retry: async (error, attempt) => {
                        this.console.warn('cloudflared attempt failed', { attempt, message: error.message });
                        // A failed attempt can still own a live process (e.g. an invalid tunnel config).
                        await this.stopCloudflared();
                        return this.storageSettings.values.cloudflareEnabled;
                    },
                });
            }
            catch (e) {
                // this error may be reached if the cloudflared backoff fails.
                this.console.error('cloudflared error', e);
            }
            finally {
                await this.stopCloudflared();
            }
        } while (this.storageSettings.values.cloudflareEnabled);
        this.cloudflaredRunning = false;
    }

    private startHealthCheck(child: ChildProcess) {
        // Clear any existing health check interval
        if (this.healthCheckInterval) {
            clearInterval(this.healthCheckInterval);
        }

        // Local failure counter - only accessible within this method
        let failureCount = 0;
        const maxFailuresBeforeRestart = 3;
        const alertTitle = 'Cloudflared health check failed 3 times consecutively. Restarting cloudflared process.';

        const check = async () => {
            // Only perform health check if cloudflare is enabled and we have a tunnel URL
            if (!this.storageSettings.values.cloudflareEnabled || !this.cloudflareTunnel) {
                return;
            }

            try {
                const healthCheckUrl = `${this.cloudflareTunnel}/_punch/cloudflared_callback`;
                this.console.log(`Performing health check: ${healthCheckUrl}`);

                const response = await httpFetch({
                    url: healthCheckUrl,
                    responseType: 'text',
                    timeout: 30000, // 30 second timeout
                });

                this.log.clearAlert(alertTitle);

                if (response.body !== this.healthCheckToken) {
                    throw new Error(`Health check failed: Expected token ${this.healthCheckToken}, got ${response.body}`);
                }

                failureCount = 0;
                this.console.log('Cloudflared health check passed');
            } catch (error) {
                failureCount++;
                this.console.error(`Cloudflared health check failed (${failureCount}/${maxFailuresBeforeRestart}):`, error);

                if (failureCount >= maxFailuresBeforeRestart && this.cloudflared?.child === child) {
                    this.console.warn('3 consecutive health check failures detected. Restarting cloudflared process.');
                    this.log.a(alertTitle);
                    child.kill();

                    failureCount = 0;
                }
            }
        };

        // Start a new health check interval (every 2 minutes)
        this.healthCheckInterval = setInterval(check, 2 * 60 * 1000); // Run every 2 minutes
    }

    get serverIdentifier() {
        const serverIdentifier = `${this.storageSettings.values.registrationSecret}@${this.storageSettings.values.serverId}`;
        return serverIdentifier;
    }

    ensureReverseConnections() {
        while (this.reverseConnections.size < 10) {
            this.createReverseConnection();
        }
    }

    async createReverseConnection() {
        const client = tls.connect(SCRYPTED_SERVER_PORT, SCRYPTED_TUNNEL_SERVER, {
            servername: net.isIP(SCRYPTED_TUNNEL_SERVER) ? undefined : SCRYPTED_TUNNEL_SERVER,
        });
        this.reverseConnections.add(client);
        const random = Math.random().toString(36).substring(2);
        let claimed = false;
        client.on('error', e => {
            this.console.error('scrypted server reverse connection error:', random, e);
        });
        client.on('close', () => {
            this.console.log('scrypted server reverse connection ended:', random);
            this.reverseConnections.delete(client);

            if (claimed)
                this.ensureReverseConnections();
        });

        client.write(`reverse:${this.serverIdentifier}\n`);

        try {
            const read = await readLine(client);
        }
        catch (e) {
            return;
        }
        claimed = true;
        let local: any;

        await new Promise(resolve => process.nextTick(resolve));
        const port = (this.server.address() as any).port;

        local = net.connect({
            port,
            host: '127.0.0.1',
        });
        await new Promise(resolve => process.nextTick(resolve));

        client.pipe(local).pipe(client);
    }

    async oauthCallback(req: http.IncomingMessage, res: http.ServerResponse) {
        const reqUrl = new URL(req.url, 'https://localhost');

        try {
            const callback_url = reqUrl.searchParams.get('callback_url');
            if (!callback_url) {
                const html =
                    "<head>\n" +
                    "    <script>\n" +
                    "        window.location = '/web/oauth/callback?callback_url=' + encodeURIComponent(window.location.toString());\n" +
                    "    </script>\n" +
                    "</head>\n" +
                    "</head>\n" +
                    "</html>"
                res.end(html);
                return;
            }

            const url = new URL(callback_url as string);
            if (url.search) {
                const state = url.searchParams.get('state');
                if (state) {
                    const { s, d, r, n } = JSON.parse(state);
                    if (!n || n !== this.storageSettings.values.stateNonce) {
                        this.console.warn('rejected oauth callback with an invalid state nonce', req.socket?.remoteAddress);
                        res.writeHead(401);
                        res.end();
                        return;
                    }
                    this.storageSettings.values.stateNonce = undefined;
                    url.searchParams.set('state', s);
                    const oauthClient = systemManager.getDeviceById<OauthClient>(d);
                    await oauthClient.onOauthCallback(url.toString()).catch();
                    res.statusCode = 302;
                    res.setHeader('Location', r);
                    res.end();
                    return;
                }
            }
            if (url.hash) {
                const hash = new URLSearchParams(url.hash.substring(1));
                const state = hash.get('state');
                if (state) {
                    const { s, d, r, n } = JSON.parse(state);
                    if (!n || n !== this.storageSettings.values.stateNonce) {
                        this.console.warn('rejected oauth callback with an invalid state nonce', req.socket?.remoteAddress);
                        res.writeHead(401);
                        res.end();
                        return;
                    }
                    this.storageSettings.values.stateNonce = undefined;
                    hash.set('state', s);
                    url.hash = '#' + hash.toString();
                    const oauthClient = systemManager.getDeviceById<OauthClient>(d);
                    await oauthClient.onOauthCallback(url.toString());
                    res.statusCode = 302;
                    res.setHeader('Location', r);
                    res.end();
                    return;
                }
            }

            throw new Error('no state object found in query or hash');
        }
        catch (e) {
            res.statusCode = 500;
            res.end();
        }
    }

    async doCloudflaredLogin(domain: string) {
        if (!domain) {
            this.requestCloudflaredStop();
            return;
        }

        // this.log.a('Visit the URL printed in the Scrypted Cloud plugin console to log into Cloudflare.');
        const customDomain = this.storageSettings.values.cloudflaredTunnelCustomDomain;
        try {
            this.cloudflaredLoginController?.abort();
            this.cloudflaredLoginController = new AbortController();
            const { bin } = await installCloudflared();
            const jsonContents = await createLocallyManagedTunnel(domain, bin, this.cloudflaredLoginController.signal, url => {
                this.console.warn('Cloudflare login URL:', url);
                this.storageSettings.values.cloudflaredTunnelLoginUrl = `<div style="padding-bottom: 16px"><a href="${url}" target="_blank" >Click here to log into Cloudflare</a></div>`;
                this.storageSettings.settings.cloudflaredTunnelLoginUrl.hide = false;
                this.onDeviceEvent(ScryptedInterface.Settings, undefined);
            });
            this.storageSettings.values.cloudflaredTunnelCredentials = jsonContents;
            this.storageSettings.values.cloudflaredTunnelToken = undefined;
            this.requestCloudflaredStop();
        }
        catch (e) {
            if (customDomain)
                this.storageSettings.values.cloudflaredTunnelCustomDomain = undefined;
            this.console.error('cloudflared login error', e);
            this.log.a('Cloudflare login error. See console logs.');
        }
    }
}

export default ScryptedCloud;
