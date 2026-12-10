/**
 * @internal
 * Where the shader compiler finds the GLSL to WGSL converter. The converter
 * is large and only shaders written in GLSL need it, so the compiler does
 * not import it: `ShaderConverter` puts itself here when its module is part
 * of the application (see `ShaderConverter.enable`).
 */
export const GLSLHook: { convert: ((source: string) => { sourceCode: string }) | null } = { convert: null };
