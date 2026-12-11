import { Camera3D } from '../..';
import { Picker_cs } from '../../assets/shader/compute/Picker_cs';
import { View3D } from '../../core/View3D';
import { GlobalBindGroup } from '../../gfx/graphics/webGpu/core/bindGroups/GlobalBindGroup';
import { ComputeGPUBuffer } from '../../gfx/graphics/webGpu/core/buffer/ComputeGPUBuffer';
import { ComputeShader } from '../../gfx/graphics/webGpu/shader/ComputeShader';
import { GBufferFrame } from '../../gfx/renderJob/frame/GBufferFrame';
import { Vector2 } from '../../math/Vector2';
import { Vector3 } from '../../math/Vector3';
/**
 * @internal
 */
export class PickCompute {
    private _computeShader: ComputeShader;
    private _outBuffer: ComputeGPUBuffer;
    constructor() { }

    public init(view: View3D) {
        let rtFrame = GBufferFrame.getGBufferFrame(GBufferFrame.colorPass_GBuffer, view.engine3D.context3D);
        this._computeShader = new ComputeShader(Picker_cs);

        // Mirror the render-pipeline's USE_LOGDEPTH define onto the picker
        // compute shader so the gBuffer-decode path picks the log-aware
        // reconstruction branch (otherwise log-encoded depth would be
        // unprojected as if it were NDC z, breaking pick worldPos).
        this._computeShader.setDefine(`USE_LOGDEPTH`, !!view.engine3D.setting.render.useLogDepth);

        this._outBuffer = new ComputeGPUBuffer(32);
        this._computeShader.setStorageBuffer('outBuffer', this._outBuffer);
        this._computeShader.setSamplerTexture('gBufferTexture', rtFrame.getCompressGBufferTexture());
    }

    compute(view: View3D) {
        let stand = GlobalBindGroup.getCameraGroup(view.camera);
        this._computeShader.setStorageBuffer('globalUniform', stand.uniformGPUBuffer);

        const gpu = view.engine3D.context3D.gpuContext;
        let command = gpu.beginCommandEncoder();
        gpu.computeCommand(command, [this._computeShader]);
        gpu.endCommandEncoder(command);
        this._outBuffer.readBuffer();
    }

    /**
     * Returns matrix id belongs to this model
     * @returns
     */
    public getPickMeshID(): number {
        var meshID = this._outBuffer.outFloat32Array[0] + 0.1;
        return Math.floor(meshID);
    }

    /**
     * The id a shader wrote for the item under the pointer (a line, a point of a cloud),
     * when it writes its G-buffer by hand with w = -1: x = depth, y = mesh id, z = this id.
     * -1 for everything else.
     */
    public getPickMeshSubID(): number {
        const id = this._outBuffer.outFloat32Array[16];
        return id < 0 ? -1 : Math.floor(id + 0.1);
    }

    /**
     * Returns world position of pick result
     * @returns
     */
    public getPickWorldPosition(target?: Vector3): Vector3 {
        target ||= new Vector3();
        var x = this._outBuffer.outFloat32Array[4];
        var y = this._outBuffer.outFloat32Array[5];
        var z = this._outBuffer.outFloat32Array[6];
        target.set(x, y, z);

        if (Camera3D.mainCamera._boundCtx?.engine?.setting.useRTE) {
            Vector3.add(target, Camera3D.mainCamera.transform.worldPosition, target);
        }
        
        return target;
    }

    /**
     * Returns world position of pick result
     * @returns
     */
    public getPickWorldNormal(target?: Vector3): Vector3 {
        target ||= new Vector3();
        var x = this._outBuffer.outFloat32Array[8];
        var y = this._outBuffer.outFloat32Array[9];
        var z = this._outBuffer.outFloat32Array[10];
        target.set(x, y, z).normalize();
        return target;
    }

    /**
     * Returns screen coord of mouse
     * @returns
     */
    public getPickScreenUV(target?: Vector2): Vector2 {
        target ||= new Vector2();
        var x = this._outBuffer.outFloat32Array[2];
        var y = this._outBuffer.outFloat32Array[3];
        target.set(x, y);
        return target;
    }
}
