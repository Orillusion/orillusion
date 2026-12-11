import type { Camera3D } from '../../../core/Camera3D';
import type { Scene3D } from '../../../core/Scene3D';
import type { View3D } from '../../../core/View3D';

/** A node that decides what it draws for each camera of a frame; see {@link CameraCullHooks}. */
export interface CameraCulled {
    /**
     * Called before the render pass of `camera` is begun, so the node may run compute
     * passes of its own.
     * @param sidePlanesOnly the camera is a shadow camera: what stands between the light
     * and its frustum still casts into it, so only the four side planes reject.
     */
    cullForCamera(view: View3D, camera: Camera3D, sidePlanesOnly: boolean): void;
}

/**
 * Nodes that prepare their own draws for every camera a frame renders with: the view
 * camera, the shadow cameras, the faces of a reflection probe, scene captures. The
 * passes call {@link notify} before they begin the render pass of a camera; a node
 * that draws through indirect arguments (a batch of instances culled on the GPU, for
 * one) fills them there. Unlike `setting.render.gpuCull` this is always on: it costs
 * nothing in a scene that registered no node.
 * @group Graph
 */
export class CameraCullHooks {
    private static _scenes: WeakMap<Scene3D, Set<CameraCulled>> = new WeakMap();

    public static add(scene: Scene3D, node: CameraCulled): void {
        let nodes = this._scenes.get(scene);
        if (!nodes) this._scenes.set(scene, nodes = new Set());
        nodes.add(node);
    }

    public static remove(scene: Scene3D, node: CameraCulled): void {
        this._scenes.get(scene)?.delete(node);
    }

    public static notify(view: View3D, camera: Camera3D, sidePlanesOnly: boolean = false): void {
        const nodes = view.scene && this._scenes.get(view.scene);
        if (!nodes || nodes.size === 0) return;
        for (const node of nodes) node.cullForCamera(view, camera, sidePlanesOnly);
    }
}
