/**
 * Hi-Z (max-z) depth pyramid generator.
 *
 * Two pipelines:
 *
 *   1. `HiZ_Init`: copies the scene depth buffer into pyramid mip 0 at
 *      full scene resolution. The depth buffer holds what wrote depth —
 *      the opaque scene — and the far plane (1) where nothing did.
 *      (The G-buffer's depth channel is no substitute: blended surfaces
 *      write it too, and would turn into occluders.)
 *
 *   2. `HiZ_Reduce`: per-mip 2×2 max reduction. Larger Z = farther in
 *      WebGPU NDC, so max-z gives the FARTHEST visible surface in each
 *      4-pixel block. Occlusion tests then check
 *      `if myObject.minNDCz > pyramid[mip].max → cull`.
 *
 * @internal
 */

export let HiZ_Init_cs: string = /*wgsl*/`
    @group(0) @binding(0) var srcTex: texture_depth_2d;
    @group(0) @binding(1) var dstTex: texture_storage_2d<r32float, write>;

    @compute @workgroup_size(8, 8, 1)
    fn CsMain(@builtin(global_invocation_id) gid: vec3<u32>) {
        let dstSize = textureDimensions(dstTex);
        if (gid.x >= dstSize.x || gid.y >= dstSize.y) { return; }
        let depth = textureLoad(srcTex, vec2<i32>(gid.xy), 0);
        textureStore(dstTex, vec2<i32>(gid.xy), vec4<f32>(depth, 0.0, 0.0, 0.0));
    }
`;

export let HiZ_Reduce_cs: string = /*wgsl*/`
    @group(0) @binding(0) var srcTex: texture_2d<f32>;
    @group(0) @binding(1) var dstTex: texture_storage_2d<r32float, write>;

    @compute @workgroup_size(8, 8, 1)
    fn CsMain(@builtin(global_invocation_id) gid: vec3<u32>) {
        let dstSize = textureDimensions(dstTex);
        if (gid.x >= dstSize.x || gid.y >= dstSize.y) { return; }
        let srcSize = textureDimensions(srcTex);
        // 2:1 downsample with max reduction. Clamp source coords to
        // src bounds so odd-sized mips don't read out-of-range.
        let srcCoord = vec2<i32>(i32(gid.x) * 2, i32(gid.y) * 2);
        let maxX = i32(srcSize.x) - 1;
        let maxY = i32(srcSize.y) - 1;
        let c00 = vec2<i32>(min(srcCoord.x, maxX), min(srcCoord.y, maxY));
        let c01 = vec2<i32>(min(srcCoord.x + 1, maxX), min(srcCoord.y, maxY));
        let c10 = vec2<i32>(min(srcCoord.x, maxX), min(srcCoord.y + 1, maxY));
        let c11 = vec2<i32>(min(srcCoord.x + 1, maxX), min(srcCoord.y + 1, maxY));
        let s00 = textureLoad(srcTex, c00, 0).r;
        let s01 = textureLoad(srcTex, c01, 0).r;
        let s10 = textureLoad(srcTex, c10, 0).r;
        let s11 = textureLoad(srcTex, c11, 0).r;
        var maxZ = max(max(s00, s01), max(s10, s11));
        // An odd source size leaves one more column / row than 2 x 2 blocks
        // cover; the last texel takes it in, so that every source pixel is
        // under some texel of this mip.
        let extraX = (srcSize.x & 1u) == 1u && gid.x == dstSize.x - 1u;
        let extraY = (srcSize.y & 1u) == 1u && gid.y == dstSize.y - 1u;
        if (extraX) {
            maxZ = max(maxZ, max(textureLoad(srcTex, vec2<i32>(maxX, c00.y), 0).r, textureLoad(srcTex, vec2<i32>(maxX, c10.y), 0).r));
        }
        if (extraY) {
            maxZ = max(maxZ, max(textureLoad(srcTex, vec2<i32>(c00.x, maxY), 0).r, textureLoad(srcTex, vec2<i32>(c01.x, maxY), 0).r));
        }
        if (extraX && extraY) {
            maxZ = max(maxZ, textureLoad(srcTex, vec2<i32>(maxX, maxY), 0).r);
        }
        textureStore(dstTex, vec2<i32>(gid.xy), vec4<f32>(maxZ, 0.0, 0.0, 0.0));
    }
`;
