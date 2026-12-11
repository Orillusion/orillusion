/**
 * @internal
 */
export let VertexAttributes: string = /*wgsl*/ `
    #if USE_VERTEX_PULL
    // The vertex comes out of storage buffers instead of vertex buffers: the node that
    // draws supplies ORI_VERTEX_PULL_DECL, which declares its buffers and
    // fn ORI_PullVertex(instance: u32, vertex: u32) -> VertexAttributes.
    struct VertexAttributes{
        index : u32,
        position: vec3<f32>,
        normal: vec3<f32>,
        uv: vec2<f32>,
        TEXCOORD_1: vec2<f32>,
        color: vec4<f32>,
        TANGENT: vec4<f32>,
    }
    struct VertexInput{
        @builtin(instance_index) instance : u32,
        @builtin(vertex_index) vertex : u32,
    }
    ORI_VERTEX_PULL_DECL
    #else
    struct VertexAttributes{
        @builtin(instance_index) index : u32,
        @location(auto) position: vec3<f32>,
        @location(auto) normal: vec3<f32>,
        @location(auto) uv: vec2<f32>,
        @location(auto) TEXCOORD_1: vec2<f32>,

        #if USE_VERTEX_COLOR
            @location(auto) color: vec4<f32>,
        #endif

        #if USE_TANGENT
            @location(auto) TANGENT: vec4<f32>,
        #endif

        #if USE_SKELETON || USE_METAHUMAN
            @location(auto) joints0: vec4<f32>,
            @location(auto) weights0: vec4<f32>,
            #if USE_JOINT_VEC8
                @location(auto) joints1: vec4<f32>,
                @location(auto) weights1: vec4<f32>,
            #endif
        #endif

        #if USE_MORPHTARGETS || USE_METAHUMAN
            @location(auto) vIndex: f32,
        #endif
    }
    #endif
`

/**
 * @internal
 */
export let VertexAttributes_vert: string = /*wgsl*/ `
    #include "VertexAttributes"
    #include "VertexOutput"
    #include "VertexFunction_vert"
`
