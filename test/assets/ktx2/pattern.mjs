// The image stored in the raw (not Basis) KTX2 fixtures, shared by build-fixtures.mjs,
// which writes it, and the tests, which expect it back.

/**
 * RGBA bytes of texel (x, y) of face / layer `image` at mip `level`.
 * Level 0 (`size` texels wide) has a different color at every texel; the lower
 * levels are one flat color each, so that filtering between their texels can
 * not change what is sampled.
 */
export function patternTexel(image, level, x, y, size) {
    if (level > 0) return [(40 + image * 37 + level * 61) % 256, (200 + image * 151 + level * 17) % 256, (90 + image * 53 + level * 29) % 256, 255];
    return [Math.round(x * 255 / (size - 1)), Math.round(y * 255 / (size - 1)), (40 + image * 40) % 256, (x ^ y) & 1 ? 255 : 128];
}

/** Edge length of the raw fixtures' level 0 and their number of mip levels. */
export const PATTERN_SIZE = 8;
export const PATTERN_LEVELS = 4;
