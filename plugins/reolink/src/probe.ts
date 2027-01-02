import { httpFetch } from '../../../server/src/fetch/http-fetch';

export type ReolinkProtocol = 'http' | 'https';

export interface DevInfo {
    B485: number;
    IOInputNum: number;
    IOOutputNum: number;
    audioNum: number;
    buildDay: string;
    cfgVer: string;
    channelNum: number;
    detail: string;
    diskNum: number;
    exactType: string;
    firmVer: string;
    frameworkVer: number;
    hardVer: string;
    model: string;
    name: string;
    pakSuffix: string;
    serial: string;
    type: string;
    wifi: number;
}

async function getDeviceInfoInternal(host: string, parameters: Record<string, string>, protocol: ReolinkProtocol = 'http'): Promise<DevInfo> {
    const url = new URL(`${protocol}://${host}/api.cgi`);
    const params = url.searchParams;
    params.set('cmd', 'GetDevInfo');
    for (const [key, value] of Object.entries(parameters)) {
        params.set(key, value);
    }

    const response = await httpFetch({
        url,
        responseType: 'json',
        // Reolink hubs/cameras serve HTTPS with a self-signed certificate.
        rejectUnauthorized: false,
    });

    const error = response.body?.[0]?.error;
    if (error)
        throw new Error('error during call to getDeviceInfo');

    const ret: DevInfo = response.body?.[0]?.value?.DevInfo;
    if (!ret?.type && !ret?.model && !ret?.exactType)
        throw new Error('device info return unexpected data');
    return ret;
}

export async function getDeviceInfo(host: string, username: string, password: string, protocol: ReolinkProtocol = 'http'): Promise<DevInfo> {
    const parameters = await getLoginParameters(host, username, password, undefined, protocol);
    return getDeviceInfoInternal(host, parameters.parameters, protocol);
}

async function answersApi(protocol: ReolinkProtocol, host: string) {
    try {
        // no credentials: a camera answers with a JSON "please login first" error
        const response = await httpFetch({
            url: `${protocol}://${host}/api.cgi?cmd=GetDevInfo`,
            responseType: 'json',
            rejectUnauthorized: false,
            timeout: 10000,
        });
        return Array.isArray(response.body);
    }
    catch (e) {
        return false;
    }
}

/** Prefer HTTPS, and use HTTP only if that is all the camera answers. Undefined if it answers neither, e.g. offline. */
export async function detectProtocol(ip: string, httpPort?: string): Promise<ReolinkProtocol | undefined> {
    // a stored port that is only the other scheme's default is not an override
    if (await answersApi('https', `${ip}:${httpPort && httpPort !== '80' ? httpPort : 443}`))
        return 'https';
    if (await answersApi('http', `${ip}:${httpPort && httpPort !== '443' ? httpPort : 80}`))
        return 'http';
}

interface LoginResult {
    parameters: Record<string, string>;
    leaseTimeSeconds: number;
}

interface SharedSession {
    password: string;
    parameters: Record<string, string>;
    expiresAt: number;
}

// Several Scrypted devices can point at the same Home Hub or NVR (one per channel), and every one of
// them has its own client. Left alone they all log in at the same moment when the plugin loads, each
// one first trying user/password in the URL (which hubs reject) and then opening its own token session.
// Hubs count the rejected attempts, lock the account for 5 minutes and run out of sessions, and the
// retries keep it locked. These maps make every client of the same device behave as one.

// one login at a time per device, protocol and user
const loginQueues = new Map<string, Promise<unknown>>();
// devices that rejected user/password in the URL but accepted a token login: don't probe or fall back again
const tokenOnlyHosts = new Set<string>();
// a token session belongs to the device, not to a client: clients with the same credentials share it
const sharedSessions = new Map<string, SharedSession>();
// after a lock or "max session" answer, do not send logins until it is worth trying again
const loginHolds = new Map<string, { until: number, reason: string }>();

class LoginRejectedError extends Error {
}

function sessionKey(host: string, username: string, protocol: ReolinkProtocol) {
    return `${protocol}://${host}|${username}`;
}

/** Forget a shared token session that was logged out or that the device rejected. */
export function forgetLoginSession(host: string, username: string, token: string, protocol: ReolinkProtocol = 'http') {
    const key = sessionKey(host, username, protocol);
    if (sharedSessions.get(key)?.parameters.token === token)
        sharedSessions.delete(key);
}

export function getLoginParameters(host: string, username: string, password: string, forceToken?: boolean, protocol: ReolinkProtocol = 'http'): Promise<LoginResult> {
    const key = sessionKey(host, username, protocol);
    const previous = loginQueues.get(key) || Promise.resolve();
    const current = previous.catch(() => { }).then(() => getLoginParametersInternal(host, username, password, forceToken, protocol));
    loginQueues.set(key, current);
    const cleanup = () => {
        if (loginQueues.get(key) === current)
            loginQueues.delete(key);
    };
    current.then(cleanup, cleanup);
    return current;
}

async function getLoginParametersInternal(host: string, username: string, password: string, forceToken: boolean | undefined, protocol: ReolinkProtocol): Promise<LoginResult> {
    const key = sessionKey(host, username, protocol);
    const holdKey = `${host}|${username}`;

    const shared = sharedSessions.get(key);
    // a session opened with another password says nothing about this one
    if (shared?.password === password) {
        const remaining = shared.expiresAt - Date.now();
        if (remaining > 30 * 1000)
            return { parameters: shared.parameters, leaseTimeSeconds: remaining / 1000 };
        sharedSessions.delete(key);
    }

    const hold = loginHolds.get(holdKey);
    if (hold && hold.until > Date.now())
        throw new LoginRejectedError(`not logging in to ${host} for another ${Math.ceil((hold.until - Date.now()) / 1000)}s: ${hold.reason}`);

    let probeFailed = false;
    if (!forceToken && !tokenOnlyHosts.has(host)) {
        try {
            await getDeviceInfoInternal(host, {
                user: username,
                password,
            }, protocol);
            return {
                parameters: {
                    user: username,
                    password,
                },
                leaseTimeSeconds: Infinity,
            }
        }
        catch (e) {
            probeFailed = true;
        }
    }

    try {
        const url = new URL(`${protocol}://${host}/api.cgi`);
        const params = url.searchParams;
        params.set('cmd', 'Login');

        const response = await httpFetch({
            url,
            method: 'POST',
            responseType: 'json',
            rejectUnauthorized: false,
            body: [
                {
                    cmd: 'Login',
                    action: 0,
                    param: {
                        User: {
                            userName: username,
                            password: password
                        }
                    }
                },
            ],
        });

        const token = response.body?.[0]?.value?.Token?.name || response.body?.value?.Token?.name;
        if (!token) {
            const error = response.body?.[0]?.error;
            const detail: string = error?.detail || '';
            if (error?.rspCode === -506 || /locked/i.test(detail)) {
                // the account is locked: wait for it to unlock instead of sending more logins
                const unlockSeconds = Number(error?.auth_warning_info?.unlock_time) || 300;
                loginHolds.set(holdKey, { until: Date.now() + (unlockSeconds + 2) * 1000, reason: detail || 'login locked' });
                throw new LoginRejectedError(`login to ${host} is locked: ${detail}`);
            }
            if (error?.rspCode === -5 || /max session/i.test(detail)) {
                loginHolds.set(holdKey, { until: Date.now() + 30 * 1000, reason: detail || 'max session' });
                throw new LoginRejectedError(`login to ${host} rejected: ${detail || 'max session'}`);
            }
            throw new Error('unable to login');
        }
        const { body } = response;
        const leaseTimeSeconds: number = body?.[0]?.value?.Token.leaseTime || body?.value?.Token.leaseTime;
        const parameters = {
            token,
        };
        // the device took a token login but not user/password in the URL: it only does tokens
        if (probeFailed)
            tokenOnlyHosts.add(host);
        if (leaseTimeSeconds)
            sharedSessions.set(key, { password, parameters, expiresAt: Date.now() + leaseTimeSeconds * 1000 });
        return {
            parameters,
            leaseTimeSeconds,
        }
    }
    catch (e) {
        // a device that said why it refused (locked, no sessions left), or that is known to need tokens,
        // must not be flooded with user/password requests
        if (e instanceof LoginRejectedError || tokenOnlyHosts.has(host))
            throw e;
        // if the token exchange fails, fall back to basic auth
        // TODO: maybe detect error type?
        return {
            parameters: {
                user: username,
                password,
            },
            leaseTimeSeconds: 60,
        }
    }
}
