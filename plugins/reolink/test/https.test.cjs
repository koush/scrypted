const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const { test } = require('node:test');
const sdkRequire = createRequire(require.resolve('@scrypted/sdk'));
const ts = sdkRequire('typescript');
const { outputText } = ts.transpileModule(readFileSync(resolve(__dirname, '../src/reolink-api.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021, esModuleInterop: true },
});

function harness(https) {
    const urls = [];
    const logins = [];
    const forgets = [];
    const dependencies = {
        '@scrypted/common/src/http-auth-fetch': {
            authHttpFetch: async opts => {
                urls.push(new URL(opts.url));
                return { statusCode: 200, headers: new Headers(), body: [{ value: { state: 1, DevInfo: { model: 'Test' } } }] };
            },
        },
        stream: require('node:stream'),
        '@scrypted/common/src/sleep': {},
        './probe': {
            forgetLoginSession: (...args) => forgets.push(args),
            getLoginParameters: async (...args) => { logins.push(args); return { parameters: { token: 't' }, leaseTimeSeconds: 3600 }; },
        },
    };
    const module = { exports: {} };
    new Function('require', 'module', 'exports', outputText)(name => {
        if (Object.hasOwn(dependencies, name)) return dependencies[name];
        throw new Error(`Unexpected test dependency: ${name}`);
    }, module, module.exports);
    const client = new module.exports.ReolinkCameraClient('camera', 'admin', 'secret', 0, { log() {}, warn() {}, error() {} }, false, https);
    return { client, urls, logins, forgets };
}

for (const [https, protocol] of [[undefined, 'http'], [false, 'http'], [true, 'https']]) {
    test(`https=${https} uses ${protocol} for login, requests and logout`, async () => {
        const h = harness(https);
        await h.client.getDeviceInfo();
        await h.client.getMotionState();
        await h.client.jpegSnapshot();
        await h.client.logout();
        assert.equal(h.urls.length, 4);
        assert.deepEqual([...new Set(h.urls.map(u => u.protocol))], [`${protocol}:`]);
        assert.equal(h.logins[0].at(-1), protocol);
        assert.equal(h.forgets[0].at(-1), protocol);
    });
}

const probe = ts.transpileModule(readFileSync(resolve(__dirname, '../src/probe.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021 },
}).outputText;

for (const [name, httpPort, answers, expected] of [
    ['prefers https when both answer', undefined, ['https://camera:443', 'http://camera:80'], 'https'],
    ['keeps http when https is disabled', undefined, ['http://camera:80'], 'http'],
    ['uses https when http is off or redirects', '80', ['https://camera:443'], 'https'],
    ['honors a custom http port', '8080', ['http://camera:8080'], 'http'],
    ['decides nothing when the camera is offline', undefined, [], undefined],
]) {
    test(`detectProtocol ${name}`, async () => {
        const module = { exports: {} };
        const httpFetch = async ({ url }) => {
            if (!answers.some(a => url.startsWith(`${a}/`))) throw new Error('refused');
            return { body: [{ error: { rspCode: -6 } }] };
        };
        new Function('require', 'module', 'exports', probe)(() => ({ httpFetch }), module, module.exports);
        assert.equal(await module.exports.detectProtocol('camera', httpPort), expected);
    });
}
