import commonjs from '@rollup/plugin-commonjs';
import json from '@rollup/plugin-json';
import resolve from '@rollup/plugin-node-resolve';
import typescript from '@rollup/plugin-typescript';
import virtual from '@rollup/plugin-virtual';
import { defineConfig } from 'rollup';
import fs from 'fs';
import path from 'path';
import terser from '@rollup/plugin-terser';

// replace createRequire to force rollup.
function replaceCreateRequire() {
    return {
        name: 'replace-create-require',
        transform(code, id) {
            const packageRequireRegex = /const\s+.*?\s*=\s*createRequire.*?;/;
            if (packageRequireRegex.test(code)) {
                return {
                    code: code.replace(
                        packageRequireRegex,
                        '',
                    ),
                    map: null,
                };
            }
            return null;
        }
    };
}

// matter.js includes a Bun-only sqlite driver that is imported dynamically.
// Rollup hoists the commonjs require to the top level, so replace it with a
// stub that is never used on Node.js.
function bunSqliteStub() {
    return {
        name: 'bun-sqlite-stub',
        resolveId(source) {
            if (source === 'bun:sqlite' || source.startsWith('bun:sqlite?'))
                return '\0bun:sqlite';
        },
        load(id) {
            if (id === '\0bun:sqlite')
                return `export class Database {
    constructor() {
        throw new Error('bun:sqlite is only available in Bun');
    }
}
export const constants = {};
export default { Database, constants };`;
        },
    };
}

// optional dependencies are installed by the server at runtime and resolved
// through require/NODE_PATH. esm output cannot resolve them with a bare import,
// so route them through require in the banner shim below.
function optionalDependencyShims() {
    const isOptionalDependency = (id) => optionalDependencies.some(dep => id === dep || id.startsWith(dep + '/'));
    return {
        name: 'optional-dependency-shims',
        resolveId(source) {
            if (isOptionalDependency(source))
                return source;
        },
        load(id) {
            if (isOptionalDependency(id))
                return `const m = require(${JSON.stringify(id)});
export default m && m.__esModule ? m.default : m;`;
        },
    };
}

const cwd = process.cwd();
const packageJson = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json').toString()));
const optionalDependencies = Object.keys(packageJson.optionalDependencies || {});
const isEsm = packageJson.type === 'module';
const external = isEsm ? [] : optionalDependencies.slice();
const tsconfig = JSON.parse(fs.readFileSync(path.join(cwd, 'tsconfig.json').toString()));
const isProduction = process.env.NODE_ENV === 'production';

external.push(
    '@scrypted/node-pty',
    'node-forge',
    'sharp',
    'level',
    'source-map-support/register',
    'adm-zip',
    "memfs",
    "realfs",
    "fakefs",
    "mdns",
    "typescript",
);

const defaultMainNodeJs = 'main.nodejs.js';
const entries = [];
if (packageJson.exports) {
    for (const [key, value] of Object.entries(packageJson.exports)) {
        entries.push({
            filename: key,
            output: value,
        });
    }
}
else {
    if (fs.existsSync('./src/main.ts')) {
        entries.push({
            filename: './src/main.ts',
            output: defaultMainNodeJs,
        });
    }
}

if (!entries?.length)
    throw new Error('unable to locate src/main.ts');

const config = defineConfig(
    entries.map(entry => ({
        input: `${entry.filename.slice(0, -3)}.nodejs.ts`,
        output: {
            exports: "named",
            strict: false,
            sourcemap: true,
            sourcemapExcludeSources: true,
            preserveModules: false,

            inlineDynamicImports: true,
            file: `${process.env.NODE_ENV === 'production' ? 'dist' : 'out'}/${entry.output}`,
            // dir: `${process.env.NODE_ENV === 'production' ? 'dist' : 'out'}`,

            format: packageJson.type === 'module' ? 'esm' : 'commonjs',
            // necessary for es module since it is loaded from a file.
            // no harm having this for commonjs since this is the same path server uses.
            banner: (entry) => {
                return `//# sourceURL=/plugin/${entry.name}.js
${isEsm ? `
import { createRequire as __scryptedCreateRequire } from 'node:module';
// residual require calls from bundled commonjs dependencies, and the optional
// dependency shims, resolve from here through the server's NODE_PATH.
globalThis.require = __scryptedCreateRequire(import.meta.url);
` : ''}`
            },
        },
        external,

        plugins: [
            replaceCreateRequire(),
            bunSqliteStub(),
            isEsm && optionalDependencyShims(),
            // use this to inject sdk init.
            virtual({
                [`${entry.filename.slice(0, -3)}.nodejs.ts`]:
                    `
                    export * from '${entry.filename}';
                    ` +
                    (!entry.filename.endsWith('main.ts')
                        ? ''

                        : `
                    export { default } from '${entry.filename}';
                    `)
            }),

            typescript(tsconfig),
            commonjs({
                // need ts extension so require calls in ts get resolved.
                extensions: ['.js', '.ts'],
                transformMixedEsModules: true,
                ignoreDynamicRequires: true,
            }),
            resolve({
                extensions: ['.js', '.ts'],
                browser: false,
                preferBuiltins: true,
            }),
            json(),
            isProduction &&
            terser({
                compress: {
                    typeofs: false,
                },
                // mangle: {
                //     properties: {
                //         regex: /^[\$_]/
                //     }
                // },
            })
        ]
    })),
);

export default config;
