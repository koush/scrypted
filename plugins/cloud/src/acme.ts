import * as acme from 'acme-client';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { httpFetch } from '../../../server/src/fetch/http-fetch';

const RENEW_BEFORE_MS = 30 * 24 * 60 * 60 * 1000;
const ACCOUNT_KEY_FILE = 'account.key';
const ACCOUNT_META_FILE = 'account.json';

export interface StoredCertificate {
    serviceKey?: string;
    certificate?: string;
    acme?: boolean;
    domain?: string;
    domains?: string[];
    notAfter?: string;
    version?: string;
}

export interface AcmeCertificate {
    serviceKey: string;
    certificate: string;
    domain: string;
    domains: string[];
    notAfter: string;
    renewed: boolean;
}

function getAcmeDir() {
    const pluginVolume = process.env.SCRYPTED_PLUGIN_VOLUME;
    if (!pluginVolume)
        throw new Error('SCRYPTED_PLUGIN_VOLUME is not set.');
    return path.join(pluginVolume, 'acme');
}

function getDirectoryUrl() {
    return process.env.SCRYPTED_ACME_DIRECTORY || acme.directory.letsencrypt.production;
}

export function inspectCertificate(certificate: string) {
    try {
        const x509 = new crypto.X509Certificate(certificate);
        const info = acme.crypto.readCertificateInfo(certificate);
        const now = Date.now();
        const validFrom = new Date(x509.validFrom).getTime();
        const validTo = new Date(x509.validTo).getTime();
        const domains = [info.domains.commonName, ...(info.domains.altNames || [])].filter(Boolean);
        return {
            valid: validFrom <= now && now <= validTo,
            selfSigned: x509.issuer === x509.subject,
            domains,
            notBefore: new Date(info.notBefore).toISOString(),
            notAfter: new Date(info.notAfter).toISOString(),
            issuer: x509.issuer,
            subject: x509.subject,
            fingerprint: x509.fingerprint256,
        };
    }
    catch (e) {
        return undefined;
    }
}

async function readFileIfExists(file: string) {
    try {
        return await fs.promises.readFile(file, 'utf8');
    }
    catch (e) {
        return undefined;
    }
}

async function writeSecureFile(file: string, data: string | Buffer) {
    const dir = path.dirname(file);
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    await fs.promises.writeFile(tmp, data, { mode: 0o600 });
    await fs.promises.rename(tmp, file);
}

export function getValidWildcardCertificate(storedCertificate?: StoredCertificate) {
    if (!storedCertificate?.acme || !storedCertificate.serviceKey || !storedCertificate.certificate)
        return;
    const info = inspectCertificate(storedCertificate.certificate);
    if (!info || !info.valid || info.selfSigned || new Date(info.notAfter).getTime() - Date.now() <= RENEW_BEFORE_MS)
        return;
    const domain = storedCertificate.domain || info.domains.find(domain => !domain.startsWith('*.'));
    if (!domain)
        return;
    return {
        serviceKey: storedCertificate.serviceKey,
        certificate: storedCertificate.certificate,
        domain,
        domains: info.domains,
        notAfter: info.notAfter,
        renewed: false,
    };
}

export async function ensureWildcardCertificate(options: {
    server: string;
    token: string;
    storedCertificate?: StoredCertificate;
    log?: (message: string) => void;
}): Promise<AcmeCertificate> {
    const log = options.log || (() => { });
    const cached = getValidWildcardCertificate(options.storedCertificate);
    if (cached)
        return cached;

    const domainResponse = await httpFetch({
        url: `https://${options.server}/_punch/client-domain`,
        headers: {
            Authorization: `Bearer ${options.token}`,
        },
        responseType: 'json',
        timeout: 15000,
    });
    const domain = domainResponse.body?.domain as string;
    if (!domain)
        throw new Error('Scrypted Cloud did not return a client domain.');

    const names = [domain, `*.${domain}`];

    const storedCertificate = options.storedCertificate;
    if (storedCertificate?.serviceKey && storedCertificate?.certificate) {
        const info = inspectCertificate(storedCertificate.certificate);
        if (info && names.every(name => info.domains.includes(name)) && new Date(info.notAfter).getTime() - Date.now() > RENEW_BEFORE_MS) {
            return {
                serviceKey: storedCertificate.serviceKey,
                certificate: storedCertificate.certificate,
                domain,
                domains: info.domains,
                notAfter: info.notAfter,
                renewed: false,
            };
        }
    }

    const dir = getAcmeDir();
    const accountKeyFile = path.join(dir, ACCOUNT_KEY_FILE);
    const accountMetaFile = path.join(dir, ACCOUNT_META_FILE);

    let accountKey = await readFileIfExists(accountKeyFile);
    if (!accountKey) {
        accountKey = (await acme.crypto.createPrivateKey()).toString();
        await writeSecureFile(accountKeyFile, accountKey);
    }

    let accountUrl: string | undefined;
    const accountMeta = await readFileIfExists(accountMetaFile);
    if (accountMeta) {
        try {
            accountUrl = JSON.parse(accountMeta).accountUrl;
        }
        catch (e) {
        }
    }

    const client = new acme.Client({
        directoryUrl: getDirectoryUrl(),
        accountKey,
        accountUrl,
    });

    try {
        client.getAccountUrl();
    }
    catch (e) {
        await client.createAccount({
            termsOfServiceAgreed: true,
        });
    }

    const [certKey, csr] = await acme.crypto.createCsr({
        commonName: domain,
        altNames: names,
    });

    const setChallenge = async (value: string) => {
        log(`creating ACME DNS-01 challenge for ${domain}`);
        await httpFetch({
            url: `https://${options.server}/_punch/acme/challenge`,
            method: 'POST',
            headers: {
                Authorization: `Bearer ${options.token}`,
            },
            body: { value },
            responseType: 'json',
            timeout: 15000,
        });
    };

    const removeChallenge = async (value: string) => {
        log(`removing ACME DNS-01 challenge for ${domain}`);
        await httpFetch({
            url: `https://${options.server}/_punch/acme/challenge`,
            method: 'DELETE',
            headers: {
                Authorization: `Bearer ${options.token}`,
            },
            body: { value },
            responseType: 'json',
            timeout: 15000,
        });
    };

    const order = await client.createOrder({
        identifiers: names.map(value => ({ type: 'dns', value })),
    });
    const authorizations = await client.getAuthorizations(order);

    const activeChallenges: { challenge: any; keyAuthorization: string }[] = [];
    let certificate: string;
    try {
        for (const authz of authorizations) {
            if (authz.status === 'valid')
                continue;
            const challenge = authz.challenges.find(challenge => challenge.type === 'dns-01');
            if (!challenge)
                throw new Error(`No dns-01 challenge available for ${authz.identifier.value}.`);
            const keyAuthorization = await client.getChallengeKeyAuthorization(challenge);
            await setChallenge(keyAuthorization);
            activeChallenges.push({
                challenge,
                keyAuthorization,
            });
        }

        for (const { challenge } of activeChallenges)
            await client.completeChallenge(challenge);

        await Promise.all(activeChallenges.map(({ challenge }) => client.waitForValidStatus(challenge)));

        const finalized = await client.finalizeOrder(order, csr);
        certificate = (await client.getCertificate(finalized)).toString();
    }
    finally {
        for (const { keyAuthorization } of activeChallenges) {
            try {
                await removeChallenge(keyAuthorization);
            }
            catch (e) {
                log(`failed to remove ACME DNS-01 challenge: ${e.message}`);
            }
        }
    }

    try {
        const accountUrl = client.getAccountUrl();
        if (accountUrl)
            await writeSecureFile(accountMetaFile, JSON.stringify({ accountUrl }, null, 2));
    }
    catch (e) {
    }

    const info = inspectCertificate(certificate);
    return {
        serviceKey: certKey.toString(),
        certificate,
        domain,
        domains: info?.domains || names,
        notAfter: info?.notAfter || new Date().toISOString(),
        renewed: true,
    };
}
