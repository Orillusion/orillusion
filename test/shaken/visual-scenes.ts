// Entry of the tree-shaken bundle served at /__shaken__/visual-scenes.js
// (see `shakenBundles` in vite.config.js). It pulls in only what the visual
// regression scenes import, the way an application would.
export { Engine3D, GetComponentClass, GetShader, PrefabParser } from '@orillusion/core';
export { VISUAL_SCENES } from '../visual/scenes';
