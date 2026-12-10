// Entry of the tree-shaken bundle served at /__shaken__/optional-features.js:
// an application that uses the opt-in water, fluid, decal and global
// illumination components and shaders written in GLSL.
// Importing a class is not enough for a bundler to keep its module — the
// application has to use it, so the classes are used here.
import {
    CameraUtil, DecalComponent, Engine3D, FluidRenderer, GlobalIlluminationComponent, RenderShaderPass, Scene3D, ShaderConverter, View3D, WaterRenderer,
} from '@orillusion/core';

ShaderConverter.enable();

export const features = { WaterRenderer, FluidRenderer, DecalComponent, GlobalIlluminationComponent };
export { CameraUtil, Engine3D, RenderShaderPass, Scene3D, ShaderConverter, View3D };
