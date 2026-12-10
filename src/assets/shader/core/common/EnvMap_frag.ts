/**
 * @internal
 */
export let EnvMap_frag: string = /*wgsl*/ `
    // One environment cube map, with its mip chain as the roughness levels. (There used to be
    // a second binding, prefilterMap, that always held the same texture.)
    @group(1) @binding(auto)
    var envMapSampler: sampler;
    @group(1) @binding(auto)
    var envMap: texture_cube<f32>;
`