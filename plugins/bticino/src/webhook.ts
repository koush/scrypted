import { randomBytes, timingSafeEqual } from 'crypto';

interface WebhookStorage {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
}

interface WebhookRequest {
    url?: string;
    rootPath?: string;
}

export function getWebhookSecret(storage: WebhookStorage, key: string): string {
    let secret = storage.getItem(key);
    if (!secret) {
        secret = randomBytes(16).toString('hex');
        storage.setItem(key, secret);
    }
    return secret;
}

function isSecretValid(actual: string, expected: string): boolean {
    const encode = (value: string) => new Uint8Array(Buffer.from(value));
    const actualBuffer = encode(actual);
    const expectedBuffer = encode(expected);
    return actualBuffer.length === expectedBuffer.length && timingSafeEqual(actualBuffer, expectedBuffer);
}

/**
 * Returns the callback segment for a webhook request of the form
 * `<rootPath>/<secret>/<callback>`.
 */
export function getWebhookCallback(request: WebhookRequest, secret: string): string | undefined {
    const pathname = (request.url || '').split('?')[0];
    const rootPath = (request.rootPath || '').replace(/\/+$/, '');
    if (!pathname.startsWith(rootPath + '/'))
        return undefined;

    const parts = pathname.substring(rootPath.length + 1).split('/').filter(part => !!part);
    if (parts.length !== 2 || !isSecretValid(parts[0], secret))
        return undefined;
    return parts[1];
}
