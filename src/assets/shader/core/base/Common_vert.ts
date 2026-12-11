/**
 * @internal
 */
export let Common_vert: string = /*wgsl*/ `
    #include "WorldMatrixUniform"
    #include "VertexAttributes_vert"
    #include "GlobalUniform"
    #include "Inline_vert"
    @vertex
    #if USE_VERTEX_PULL
    fn VertMain( input:VertexInput ) -> VertexOutput {
        let vertex = ORI_PullVertex(input.instance, input.vertex);
    #else
    fn VertMain( vertex:VertexAttributes ) -> VertexOutput {
    #endif
        vertex_inline(vertex);
        vert(vertex);
        return ORI_VertexOut ;
    }
`