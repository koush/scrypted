import { Image, MediaConverter, MediaObjectOptions, ScryptedDeviceBase, ScryptedMimeTypes, ScryptedNativeId } from "@scrypted/sdk";

export const ImageWriterNativeId = 'imagewriter';
export class ImageWriter extends ScryptedDeviceBase implements MediaConverter {
    constructor(nativeId: ScryptedNativeId) {
        super(nativeId)

        this.converters = [[ScryptedMimeTypes.Image, 'image/*', false]];
    }

    async convertMedia(data: any, fromMimeType: string, toMimeType: string, options?: MediaObjectOptions): Promise<any> {
        const image = data as Image;
        return image.toBuffer({
            format: 'jpg',
        });
    }
}
