/**
 * @internal
 */
export let InstanceUniform: string = /*wgsl*/ `
    #if USE_INSTANCEDRAW
        struct InstanceUniform {
            matrixIDs : array<i32>
        };
        // binding 7 belongs to irradianceData (Irradiance_frag), which the lit
        // shaders include; sharing it made every instanced lit pipeline invalid
        @group(2) @binding(6)
        var<storage, read> instanceDrawID : InstanceUniform;
    #endif
`