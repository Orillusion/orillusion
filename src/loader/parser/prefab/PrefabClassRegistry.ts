import { MirrorComponent } from "../../../components/MirrorComponent";
import { SceneCaptureCameraComponent } from "../../../components/SceneCaptureCameraComponent";
import { SkeletonAnimationComponent } from "../../../components/SkeletonAnimationComponent";
import { AnimatorComponent } from "../../../components/anim/AnimatorComponent";
import { DirectLight } from "../../../components/lights/DirectLight";
import { Light } from "../../../components/lights/Light";
import { PointLight } from "../../../components/lights/PointLight";
import { RectLight } from "../../../components/lights/RectLight";
import { SpotLight } from "../../../components/lights/SpotLight";
import { LODGroup } from "../../../components/renderer/LODGroup";
import { MaterialVariants } from "../../../components/renderer/MaterialVariants";
import { MeshFilter } from "../../../components/renderer/MeshFilter";
import { MeshRenderer } from "../../../components/renderer/MeshRenderer";
import { SkinnedMeshRenderer } from "../../../components/renderer/SkinnedMeshRenderer";
import { SkinnedMeshRenderer2 } from "../../../components/renderer/SkinnedMeshRenderer2";
import { SpriteBatch } from "../../../components/renderer/SpriteBatch";
import { SpriteRenderer } from "../../../components/renderer/SpriteRenderer";
import { SpriteShader } from "../../../gfx/graphics/webGpu/shader/SpriteShader";
import { GetComponentClass, GetShader, RegisterComponent, RegisterShader } from "../../../util/SerializeDecoration";
import { EarthAtmShader } from "./mats/shader/EarthAtmShader";
import { EarthSkyShader } from "./mats/shader/EarthSkyShader";
import { LitHairShader } from "./mats/shader/LitHairShader";
import { LitSSSShader } from "./mats/shader/LitSSSShader";
import { LitShader } from "./mats/shader/LitShader";
import { QuadShader } from "./mats/shader/QuadShader";
import { SkyShader } from "./mats/shader/SkyShader";
import { UnLitShader } from "./mats/shader/UnLitShader";
import { UnLitTexArrayShader } from "./mats/shader/UnLitTexArrayShader";
import { APatch } from "./prefabData/APatch";

let registered = false;

/**
 * Register every built-in component and shader a prefab can refer to by name.
 *
 * The classes also register themselves through `@RegisterComponent` /
 * `@RegisterShader` when their module is loaded. That alone is not enough for
 * an application bundle: with `sideEffects: false` a bundler leaves out the
 * module of a class the application never mentions, and its registration
 * with it. Listing the classes here keeps them in every bundle that contains
 * the prefab loader, under their real names even when the bundle is minified.
 *
 * A name that is already registered is left alone, so an application can
 * still replace a built-in class by registering its own under the same name.
 * @internal
 */
export function registerPrefabClasses(): void {
    if (registered) return;
    registered = true;

    const components: { [name: string]: Function } = {
        AnimatorComponent, APatch, DirectLight, Light, LODGroup, MaterialVariants, MeshFilter, MeshRenderer, MirrorComponent, PointLight, RectLight,
        SceneCaptureCameraComponent, SkeletonAnimationComponent, SkinnedMeshRenderer, SkinnedMeshRenderer2, SpotLight, SpriteBatch, SpriteRenderer,
    };
    for (const name in components) {
        if (!GetComponentClass(name)) RegisterComponent(components[name], name);
    }

    const shaders: { [name: string]: Function } = {
        EarthAtmShader, EarthSkyShader, LitHairShader, LitShader, LitSSSShader, QuadShader, SkyShader, SpriteShader, UnLitShader, UnLitTexArrayShader,
    };
    for (const name in shaders) {
        if (!GetShader(name)) RegisterShader(shaders[name], name);
    }
}
