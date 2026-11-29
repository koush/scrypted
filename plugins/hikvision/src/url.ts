export function formatHttpAddress(ip: string, portOverride: string, useHttps: boolean) {
    return `${ip}:${portOverride || (useHttps ? 443 : 80)}`;
}

export function formatBaseUrl(address: string, useHttps: boolean) {
    return `${useHttps ? 'https' : 'http'}://${address}`;
}
