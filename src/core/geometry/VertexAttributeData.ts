import { ArrayBufferData } from "../../gfx/graphics/webGpu/core/buffer/ArrayBufferData";

export type VertexAttributeData = {
    attribute: string,
    data: ArrayBufferData,
    /** The geometry has no such attribute: these are zeros, there because a shader declares it. */
    filled?: boolean,
}