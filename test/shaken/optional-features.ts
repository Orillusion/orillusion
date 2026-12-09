// Entry of the tree-shaken bundle served at /__shaken__/optional-features.js:
// an application that uses the opt-in water, fluid and decal components.
// Importing a class is not enough for a bundler to keep its module — the
// application has to use it, so the classes are used here.
import { CameraUtil, DecalComponent, Engine3D, FluidRenderer, Scene3D, View3D, WaterRenderer } from '@orillusion/core';

export const features = { WaterRenderer, FluidRenderer, DecalComponent };
export { CameraUtil, Engine3D, Scene3D, View3D };
