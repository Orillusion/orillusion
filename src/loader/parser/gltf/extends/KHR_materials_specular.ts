// https://github.com/KhronosGroup/glTF/tree/main/extensions/2.0/Khronos/KHR_materials_specular

import { LitMaterial } from '../../../../materials/LitMaterial';
import { Material } from '../../../../materials/Material';
import { Color } from '../../../../math/Color';

/**
 * @internal
 * @group Loader
 */
export class KHR_materials_specular {
    /**
     * `specularColorFactor` tints the dielectric F0 and `specularFactor`
     * weighs the dielectric reflectance, F0 and F90, under every light (the
     * `USE_KHR_SPECULAR` define); metals are left alone. Both land in the PBR
     * `specularColor` uniform (rgb = F0 tint, a = weight). `specularTexture`
     * (alpha) and `specularColorTexture` (rgb) multiply those per texel.
     */
    public static apply(gltf: any, dmaterial: any, tMaterial: any) {
        const ext = dmaterial.extensions?.[`KHR_materials_specular`];
        if (!ext) return;
        const c = Array.isArray(ext.specularColorFactor) ? ext.specularColorFactor : [1, 1, 1];
        const f = typeof ext.specularFactor === 'number' ? ext.specularFactor : 1;
        dmaterial.specularColorFactor = c;
        dmaterial.specularFactor = f;
        (tMaterial as Material).setUniformColor(`specularColor`, new Color(c[0], c[1], c[2], f));
        // The weight applies to dielectrics under every light, as the extension says, not
        // to the environment's specular alone as the engine's own specular intensity does.
        (tMaterial as Material).shader.setDefine('USE_KHR_SPECULAR', true);
        if (tMaterial instanceof LitMaterial) {
            if (dmaterial.specularTextureResolved) tMaterial.specularMap = dmaterial.specularTextureResolved;
            if (dmaterial.specularColorTextureResolved) tMaterial.specularColorMap = dmaterial.specularColorTextureResolved;
        }
    }
}
