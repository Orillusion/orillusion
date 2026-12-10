/**
 * @internal
 */
export let UnLitMaterialUniform_frag = /* wgsl */`


#if USE_CUSTOMUNIFORM
#else
    struct MaterialUniform {
      transformUV1:vec4<f32>,
      transformUV2:vec4<f32>,
      baseColor: vec4<f32>,
      // Before the scalar: the buffer is packed field after field, and a vec4 after an f32
      // would sit 12 bytes further in WGSL than in the buffer.
      #if USE_SLOT_FRAGMENT
      slotParam0: vec4<f32>,
      slotParam1: vec4<f32>,
      slotParam2: vec4<f32>,
      slotParam3: vec4<f32>,
      #endif
      alphaCutoff: f32,
    };
#endif


@group(2) @binding(0)
var<uniform> materialUniform: MaterialUniform;
`