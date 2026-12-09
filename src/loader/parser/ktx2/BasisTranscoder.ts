/**
 * GPU format a Basis payload was transcoded to.
 * @group Loader
 */
export type BasisTargetFormat = 'astc-4x4' | 'bc7' | 'etc2-rgba8' | 'etc2-rgb8' | 'rgba8';

/**
 * Which block-compressed families the target device can sample.
 * @group Loader
 */
export interface BasisTargetSupport {
    astc?: boolean;
    bc?: boolean;
    etc2?: boolean;
}

/**
 * Result of transcoding one KTX2 file.
 * @group Loader
 */
export interface BasisTranscodeResult {
    width: number;
    height: number;
    hasAlpha: boolean;
    /** True when the file declares the sRGB transfer function. */
    isSRGB: boolean;
    /** True for UASTC payloads, false for ETC1S. */
    isUASTC: boolean;
    target: BasisTargetFormat;
    /** 6 for a cube map, else 1. */
    faces: number;
    /** Number of array layers; 0 when the file is not an array texture. */
    layers: number;
    /**
     * Mip chain, largest level first. `images` holds every image of the
     * level — one per layer, or per cube face in the order +X, -X, +Y, -Y,
     * +Z, -Z; `data` is the first of them.
     */
    levels: { width: number, height: number, data: Uint8Array, images: Uint8Array[] }[];
}

/**
 * Runs the Basis Universal WebAssembly transcoder in a Web Worker, so decoding
 * a KTX2 texture never blocks the main thread. One worker is shared by every
 * engine on the page and is started on first use.
 * @group Loader
 */
export class BasisTranscoder {
    /**
     * Folder that holds `basis_transcoder.js` and `basis_transcoder.wasm`
     * (with a trailing slash). The files ship in `packages/basis` of the engine
     * repository; host them with your app and set this before the first KTX2
     * texture is loaded.
     */
    public static transcoderPath: string = 'https://cdn.jsdelivr.net/npm/three@0.170.0/examples/jsm/libs/basis/';

    private static _worker: Promise<Worker> | null = null;
    private static _pending: Map<number, { resolve: (r: BasisTranscodeResult) => void, reject: (e: Error) => void }> = new Map();
    private static _nextId = 1;

    /**
     * Pick the GPU format for a payload. UASTC is high quality and maps 1:1 to
     * ASTC 4x4, then to BC7; ETC1S is a subset of ETC2, which is its lossless
     * target. A size that is not a multiple of the 4x4 block, or a device with
     * no compressed format at all, falls back to RGBA8.
     */
    public static pickTarget(isUASTC: boolean, hasAlpha: boolean, width: number, height: number, support: BasisTargetSupport): BasisTargetFormat {
        return basisPickTarget(isUASTC, hasAlpha, width, height, support) as BasisTargetFormat;
    }

    /**
     * Transcode a KTX2 (Basis Universal) file.
     * @param buffer contents of the .ktx2 file; it is copied, the caller keeps ownership
     * @param support compressed formats of the target device
     */
    public static async transcode(buffer: ArrayBuffer | Uint8Array, support: BasisTargetSupport): Promise<BasisTranscodeResult> {
        const worker = await this.worker();
        const src = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
        const copy = src.slice();
        const id = this._nextId++;
        return new Promise((resolve, reject) => {
            this._pending.set(id, { resolve, reject });
            worker.postMessage({ type: 'transcode', id, buffer: copy.buffer, support: { astc: !!support.astc, bc: !!support.bc, etc2: !!support.etc2 } }, [copy.buffer]);
        });
    }

    /** Stop the worker and release the transcoder; the next transcode starts a new one. */
    public static dispose() {
        const worker = this._worker;
        this._worker = null;
        worker?.then(w => w.terminate()).catch(() => { });
        this._pending.forEach(p => p.reject(new Error('BasisTranscoder disposed')));
        this._pending.clear();
    }

    private static worker(): Promise<Worker> {
        if (!this._worker) {
            const starting = this.start();
            this._worker = starting;
            // A failed start (transcoder files unreachable) must not be cached.
            starting.catch(() => { if (this._worker === starting) this._worker = null; });
        }
        return this._worker;
    }

    private static async start(): Promise<Worker> {
        const path = this.transcoderPath;
        const [js, wasm] = await Promise.all([
            fetch(path + 'basis_transcoder.js').then(r => { if (!r.ok) throw new Error(`BasisTranscoder: ${r.status} loading ${r.url}`); return r.text(); }),
            fetch(path + 'basis_transcoder.wasm').then(r => { if (!r.ok) throw new Error(`BasisTranscoder: ${r.status} loading ${r.url}`); return r.arrayBuffer(); }),
        ]);
        const blob = new Blob([js, '\n', `const pickTarget = ${basisPickTarget};\n`, `(${basisWorker})()`], { type: 'application/javascript' });
        const url = URL.createObjectURL(blob);
        const worker = new Worker(url);
        URL.revokeObjectURL(url);
        return new Promise<Worker>((resolve, reject) => {
            worker.onerror = e => reject(new Error('BasisTranscoder worker: ' + e.message));
            worker.onmessage = e => {
                const msg = e.data;
                if (msg.type === 'ready') {
                    resolve(worker);
                } else if (msg.type === 'init-error') {
                    worker.terminate();
                    reject(new Error('BasisTranscoder: ' + msg.error));
                } else {
                    const pending = this._pending.get(msg.id);
                    if (!pending) return;
                    this._pending.delete(msg.id);
                    if (msg.type === 'error') pending.reject(new Error('BasisTranscoder: ' + msg.error));
                    else pending.resolve(msg.result);
                }
            };
            worker.postMessage({ type: 'init', wasmBinary: wasm }, [wasm]);
        });
    }
}

/** Shared by the main thread and (serialized with toString()) by the worker: must be self-contained. */
function basisPickTarget(isUASTC: boolean, hasAlpha: boolean, width: number, height: number, support: { astc?: boolean, bc?: boolean, etc2?: boolean }): string {
    if (width % 4 !== 0 || height % 4 !== 0) return 'rgba8';
    const etc2 = hasAlpha ? 'etc2-rgba8' : 'etc2-rgb8';
    if (isUASTC) {
        if (support.astc) return 'astc-4x4';
        if (support.bc) return 'bc7';
        if (support.etc2) return etc2;
    } else {
        if (support.etc2) return etc2;
        if (support.bc) return 'bc7';
        if (support.astc) return 'astc-4x4';
    }
    return 'rgba8';
}

/**
 * Worker body. It is serialized with toString(), so it must not reference
 * anything outside itself except `BASIS` (the transcoder script) and
 * `pickTarget`, both prepended to the worker source.
 */
function basisWorker() {
    // basis_transcoder.h: transcoder_texture_format
    const BASIS_FORMAT = { 'etc2-rgb8': 0, 'etc2-rgba8': 1, 'bc7': 6, 'astc-4x4': 10, 'rgba8': 13 };
    let basis: any;
    const post = (self as any).postMessage.bind(self);

    self.onmessage = (e: MessageEvent) => {
        const msg = e.data;
        if (msg.type === 'init') {
            // @ts-ignore
            BASIS({ wasmBinary: msg.wasmBinary }).then((module: any) => {
                module.initializeBasis();
                if (!module.KTX2File) throw new Error('transcoder build has no KTX2 support');
                basis = module;
                post({ type: 'ready' });
            }).catch((err: any) => post({ type: 'init-error', error: String(err?.message ?? err) }));
        } else if (msg.type === 'transcode') {
            let file: any;
            try {
                file = new basis.KTX2File(new Uint8Array(msg.buffer));
                if (!file.isValid()) throw new Error('invalid or unsupported KTX2 file (only Basis Universal ETC1S / UASTC payloads are supported)');
                const faces = file.getFaces(), layers = file.getLayers();
                if (faces !== 1 && faces !== 6) throw new Error(`KTX2 file with ${faces} faces`);
                if (faces === 6 && layers > 0) throw new Error('cube array KTX2 textures are not supported');
                const width = file.getWidth(), height = file.getHeight(), levelCount = file.getLevels();
                const hasAlpha = !!file.getHasAlpha(), isUASTC = !!file.isUASTC();
                // KHR_DF_TRANSFER_SRGB = 2
                const isSRGB = file.getDFDTransferFunc() === 2;
                // @ts-ignore
                const target = pickTarget(isUASTC, hasAlpha, width, height, msg.support);
                const format = BASIS_FORMAT[target];
                if (!file.startTranscoding()) throw new Error('startTranscoding failed');
                const levels = [], transfer = [];
                for (let level = 0; level < levelCount; level++) {
                    const info = file.getImageLevelInfo(level, 0, 0);
                    const images = [];
                    for (let layer = 0; layer < Math.max(layers, 1); layer++) {
                        for (let face = 0; face < faces; face++) {
                            const data = new Uint8Array(file.getImageTranscodedSizeInBytes(level, layer, face, format));
                            if (!file.transcodeImage(data, level, layer, face, format, 0, -1, -1)) throw new Error(`transcodeImage failed at level ${level}, layer ${layer}, face ${face}`);
                            images.push(data);
                            transfer.push(data.buffer);
                        }
                    }
                    levels.push({ width: info.origWidth, height: info.origHeight, data: images[0], images });
                }
                post({ type: 'transcode', id: msg.id, result: { width, height, hasAlpha, isSRGB, isUASTC, target, faces, layers, levels } }, transfer);
            } catch (err: any) {
                post({ type: 'error', id: msg.id, error: String(err?.message ?? err) });
            } finally {
                if (file) { file.close(); file.delete(); }
            }
        }
    };
}
