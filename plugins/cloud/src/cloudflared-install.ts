import * as cloudflared from 'cloudflared';
import fs, { rmSync } from 'fs';
import path from 'path';

export async function installCloudflared() {
    const pluginVolume = process.env.SCRYPTED_PLUGIN_VOLUME;
    const version = 8;
    const cloudflareD = path.join(pluginVolume, 'cloudflare.d', `v${version}`, `${process.platform}-${process.arch}`);
    const bin = path.join(cloudflareD, cloudflared.bin);

    if (!fs.existsSync(bin)) {
        for (let i = 0; i <= version; i++) {
            const cloudflareD = path.join(pluginVolume, 'cloudflare.d', `v${i}`);
            rmSync(cloudflareD, {
                force: true,
                recursive: true,
            });
        }
        await cloudflared.install(bin);
    }

    return {
        bin,
        cloudflareD,
    };
}
