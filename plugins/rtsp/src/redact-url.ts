import url from 'url';

// Replaces the password of a URL's user info, so the URL is safe to log.
export function redactUrlPassword(rtspUrl: string): string {
    // ignore the url.parse deprecation warning, as in rtsp.ts: the WHATWG URL class alters rtsp urls.
    const parsedUrl = url.parse(rtspUrl);
    if (!parsedUrl.auth || !parsedUrl.auth.includes(':'))
        return rtspUrl;
    return url.format({ ...parsedUrl, auth: parsedUrl.auth.replace(/:.*/, ':****') });
}
