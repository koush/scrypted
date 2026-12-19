// Read the display dimensions from an HEVC SPS NAL unit (ITU-T H.265 7.3.2.2.1).
export function getHevcSpsResolution(sps: Buffer) {
    if (!sps || ((sps[0] >> 1) & 0x3f) !== 33)
        return;

    const rbsp: number[] = [];
    for (let i = 2; i < sps.length; i++) {
        if (i >= 4 && sps[i] === 3 && sps[i - 1] === 0 && sps[i - 2] === 0 && sps[i + 1] <= 3) {
            rbsp.push(sps[++i]);
            continue;
        }
        rbsp.push(sps[i]);
    }

    let offset = 0;
    const read = (count: number) => {
        if (offset + count > rbsp.length * 8)
            throw new RangeError('Truncated HEVC SPS');
        let value = 0;
        for (let i = 0; i < count; i++, offset++)
            value = value * 2 + ((rbsp[offset >> 3] >> (7 - (offset & 7))) & 1);
        return value;
    };
    const readUe = () => {
        let zeros = 0;
        while (!read(1)) {
            if (++zeros > 31)
                throw new RangeError('Invalid HEVC SPS Exp-Golomb code');
        }
        return 2 ** zeros - 1 + read(zeros);
    };

    try {
        read(4); // sps_video_parameter_set_id
        const subLayers = read(3); // sps_max_sub_layers_minus1
        if (subLayers > 6)
            return;
        read(1); // sps_temporal_id_nesting_flag
        offset += 96; // general_profile_tier_level

        let subLayerBits = 0;
        for (let i = 0; i < subLayers; i++) {
            if (read(1))
                subLayerBits += 88; // sub_layer_profile_present_flag
            if (read(1))
                subLayerBits += 8; // sub_layer_level_present_flag
        }
        if (subLayers)
            offset += 2 * (8 - subLayers) + subLayerBits;

        readUe(); // sps_seq_parameter_set_id
        const chromaFormat = readUe();
        if (chromaFormat > 3)
            return;
        if (chromaFormat === 3)
            read(1); // separate_colour_plane_flag

        let width = readUe();
        let height = readUe();
        if (read(1)) { // conformance_window_flag
            const subWidth = chromaFormat === 1 || chromaFormat === 2 ? 2 : 1;
            const subHeight = chromaFormat === 1 ? 2 : 1;
            width -= subWidth * (readUe() + readUe());
            height -= subHeight * (readUe() + readUe());
        }
        if (width > 0 && height > 0)
            return { width, height };
    }
    catch (e) {
        if (!(e instanceof RangeError))
            throw e;
    }
}
