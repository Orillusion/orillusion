// https://github.com/KhronosGroup/glTF/tree/main/extensions/2.0/Vendor/EXT_mesh_gpu_instancing

import { InstanceDrawComponent } from "../../../../components/renderer/InstanceDrawComponent";
import { MaterialVariantBinding } from "../../../../components/renderer/MaterialVariants";
import { MeshRenderer } from "../../../../components/renderer/MeshRenderer";
import { Material } from "../../../../materials/Material";
import { Object3D } from "../../../../core/entities/Object3D";
import { BoundingBox } from "../../../../core/bound/BoundingBox";
import { Quaternion } from "../../../../math/Quaternion";
import { Vector3 } from "../../../../math/Vector3";
import { GLTFSubParser } from "../GLTFSubParser";
import { KHR_mesh_quantization } from "./KHR_mesh_quantization";

/**
 * Per-instance transforms of a node, as plain float arrays.
 * @internal
 */
export type GLTFInstancing = {
    count: number;
    /** xyz per instance */
    translation?: Float32Array;
    /** xyzw per instance */
    rotation?: Float32Array;
    /** xyz per instance */
    scale?: Float32Array;
}

/**
 * glTF `EXT_mesh_gpu_instancing`: a node's mesh drawn once per instance
 * transform.
 *
 * The instances become children of an `InstanceDrawComponent` holder under
 * the node, one `Object3D` per instance and primitive, all sharing the
 * primitive's geometry and a copy of its material; the holder draws each primitive with a
 * single instanced draw call. Instance transforms stay editable through the
 * instance objects; the holder's bound is computed once, from the loaded
 * transforms.
 *
 * Custom instance attributes (names starting with `_`) are ignored, and
 * skinned primitives are left as they are.
 *
 * @group Loader
 */
export class EXT_mesh_gpu_instancing {
    /** Suffix of the holder object's name: `<node name>_instances`. */
    public static readonly HOLDER_SUFFIX: string = '_instances';

    /** Read the TRANSLATION / ROTATION / SCALE accessors of a node, or null if the node is not instanced. */
    public static parse(parser: GLTFSubParser, node: any): GLTFInstancing | null {
        const attributes = node.extensions?.EXT_mesh_gpu_instancing?.attributes;
        if (!attributes) return null;

        const read = (name: string, numComponents: number): Float32Array | undefined => {
            if (attributes[name] === undefined) return undefined;
            const accessor = parser.parseAccessor(attributes[name]);
            if (!accessor || accessor.numComponents !== numComponents) return undefined;
            // ROTATION may be stored as normalized bytes / shorts
            const copy = { data: accessor.data, normalize: accessor.normalize, numComponents };
            KHR_mesh_quantization.dequantize(copy);
            return copy.data;
        };

        const translation = read('TRANSLATION', 3), rotation = read('ROTATION', 4), scale = read('SCALE', 3);
        const first = translation || rotation || scale;
        if (!first) return null;
        return { count: first.length / (first === rotation ? 4 : 3), translation, rotation, scale };
    }

    /**
     * Replace the plain mesh children of `node` (its primitives) with
     * `instancing.count` instances each, grouped under an
     * `InstanceDrawComponent` holder.
     * @param gltf the asset being converted; its KHR_materials_variants bindings of the
     * instanced primitives are rewired to switch every instance
     * @returns the holder, or null when the node has no instanceable primitive
     */
    public static build(node: Object3D, instancing: GLTFInstancing, gltf?: any): Object3D | null {
        const models: Object3D[] = [];
        for (const child of node.entityChildren as Object3D[]) {
            const mr = child.getComponent(MeshRenderer);
            if (mr && mr.constructor === MeshRenderer && mr.enable) models.push(child);
        }
        if (models.length == 0 || !(instancing.count > 0)) return null;

        const holder = new Object3D();
        holder.name = node.name + this.HOLDER_SUFFIX;
        node.addChild(holder);

        const { count, translation, rotation, scale } = instancing;
        const variantBindings: ((draw: InstanceDrawComponent) => void)[] = [];
        const quat = new Quaternion();
        const min = new Vector3(Infinity, Infinity, Infinity), max = new Vector3(-Infinity, -Infinity, -Infinity);
        for (const model of models) {
            const source = model.getComponent(MeshRenderer);
            // Instanced drawing switches the material's shaders to the
            // instanced variant. The glTF material may also be on meshes that
            // are not instanced, so the instances get a copy of their own.
            source.materials = source.materials.map(m => m.clone());
            const renderers: MeshRenderer[] = [source];
            // A material variant of the primitive has to reach every instance, and for
            // the same reason with copies of the variant materials. The instances are
            // then grouped anew: the group is keyed by geometry and material.
            for (const binding of (gltf?._variantBindings ?? []) as MaterialVariantBinding[]) {
                if (binding.renderer !== source) continue;
                binding.original = source.material;
                binding.byVariant.forEach((material, variant) => binding.byVariant.set(variant, material.clone()));
                variantBindings.push((draw) => {
                    binding.renderer = {
                        get material() { return source.material; },
                        set material(material: Material) {
                            for (const renderer of renderers) renderer.material = material;
                            draw.reset();
                        },
                    };
                });
            }
            // farthest the geometry reaches from its origin, whatever the rotation
            const b = source.geometry.bounds;
            const reach = Math.hypot(
                Math.max(Math.abs(b.min.x), Math.abs(b.max.x)),
                Math.max(Math.abs(b.min.y), Math.abs(b.max.y)),
                Math.max(Math.abs(b.min.z), Math.abs(b.max.z)));
            for (let i = 0; i < count; i++) {
                let instance = model;
                if (i > 0) {
                    instance = new Object3D();
                    instance.name = model.name;
                    const mr = instance.addComponent(MeshRenderer);
                    mr.castShadow = source.castShadow;
                    mr.castGI = source.castGI;
                    mr.geometry = source.geometry;
                    mr.materials = source.materials.slice();
                    renderers.push(mr);
                }
                const transform = instance.transform;
                if (translation) {
                    transform.x = translation[i * 3];
                    transform.y = translation[i * 3 + 1];
                    transform.z = translation[i * 3 + 2];
                }
                if (rotation) {
                    quat.set(rotation[i * 4], rotation[i * 4 + 1], rotation[i * 4 + 2], rotation[i * 4 + 3]);
                    quat.normalize();
                    transform.localRotQuat = quat;
                }
                if (scale) {
                    transform.scaleX = scale[i * 3];
                    transform.scaleY = scale[i * 3 + 1];
                    transform.scaleZ = scale[i * 3 + 2];
                }
                holder.addChild(instance);

                const r = reach * (scale ? Math.max(Math.abs(scale[i * 3]), Math.abs(scale[i * 3 + 1]), Math.abs(scale[i * 3 + 2])) : 1);
                const x = translation ? translation[i * 3] : 0, y = translation ? translation[i * 3 + 1] : 0, z = translation ? translation[i * 3 + 2] : 0;
                min.set(Math.min(min.x, x - r), Math.min(min.y, y - r), Math.min(min.z, z - r));
                max.set(Math.max(max.x, x + r), Math.max(max.y, y + r), Math.max(max.z, z + r));
            }
        }

        // the holder draws for all of them but has no geometry: give it a
        // (conservative) bound around the instances as they were loaded
        holder.bound = new BoundingBox().setFromMinMax(min, max);

        const draw = holder.addComponent(InstanceDrawComponent);
        for (const rewire of variantBindings) rewire(draw);
        return holder;
    }
}
