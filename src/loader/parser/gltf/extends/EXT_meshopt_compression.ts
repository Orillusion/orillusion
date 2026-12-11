// https://github.com/KhronosGroup/glTF/tree/main/extensions/2.0/Vendor/EXT_meshopt_compression

import { FileLoader } from "../../../FileLoader";
import { GLTFSubParser } from "../GLTFSubParser";

type MeshoptMode = 'ATTRIBUTES' | 'TRIANGLES' | 'INDICES';
type MeshoptFilter = 'NONE' | 'OCTAHEDRAL' | 'QUATERNION' | 'EXPONENTIAL';

/**
 * glTF `EXT_meshopt_compression`: buffer views compressed with meshoptimizer.
 *
 * Every compressed buffer view is decoded once, before the scene is parsed,
 * in a Web Worker shared by all loads. The decoder script (which embeds its
 * WebAssembly module) is fetched from {@link decoderPath} the first time a
 * compressed file is loaded; `packages/meshopt/meshopt_decoder.js` is the
 * file to host.
 *
 * @group Loader
 */
export class EXT_meshopt_compression {
    /** URL of `meshopt_decoder.js`. */
    public static decoderPath: string = 'https://cdn.jsdelivr.net/npm/meshoptimizer@0.22.0/meshopt_decoder.js';

    private static _worker: Promise<Worker>;
    private static _pending: Map<number, { resolve: (buffer: ArrayBuffer) => void, reject: (error: Error) => void }> = new Map();
    private static _requestId: number = 0;

    /** Whether any buffer view of this glTF is meshopt-compressed. */
    public static isUsed(gltf: any): boolean {
        const bufferViews = gltf?.bufferViews;
        if (!bufferViews) return false;
        for (let i = 0; i < bufferViews.length; i++) {
            if (bufferViews[i].extensions?.EXT_meshopt_compression) return true;
        }
        return false;
    }

    /**
     * Decode all compressed buffer views of `parser.gltf` and store the result
     * as their parsed data, so accessors read them like uncompressed views
     * (the fallback buffer is never touched).
     */
    public static async apply(parser: GLTFSubParser): Promise<void> {
        const gltf = parser.gltf;
        if (!this.isUsed(gltf)) return;

        const jobs: Promise<void>[] = [];
        for (let i = 0; i < gltf.bufferViews.length; i++) {
            const bufferView: any = gltf.bufferViews[i];
            const ext = bufferView.extensions?.EXT_meshopt_compression;
            if (!ext || bufferView.isParsed) continue;

            const buffer = parser.parseBuffer(ext.buffer);
            if (!buffer) throw new Error(`EXT_meshopt_compression: buffer ${ext.buffer} of bufferView ${i} is not loaded`);
            const source = new Uint8Array(buffer, ext.byteOffset || 0, ext.byteLength).slice();

            bufferView.isParsed = true;
            bufferView.dbufferView = false;
            jobs.push(this.decode(source, ext.count, ext.byteStride, ext.mode, ext.filter || 'NONE').then(decoded => {
                bufferView.dbufferView = decoded;
            }));
        }
        await Promise.all(jobs);
    }

    /**
     * Decode one compressed stream in the worker.
     * @param source compressed bytes; the underlying buffer is transferred to the worker
     * @param count number of elements (vertices or indices)
     * @param size bytes per element
     * @returns `count * size` decoded bytes
     */
    public static async decode(source: Uint8Array, count: number, size: number, mode: MeshoptMode, filter: MeshoptFilter = 'NONE'): Promise<ArrayBuffer> {
        const worker = await this.initWorker();
        return new Promise<ArrayBuffer>((resolve, reject) => {
            const id = ++this._requestId;
            this._pending.set(id, { resolve, reject });
            worker.postMessage({ id, count, size, source, mode, filter }, [source.buffer]);
        });
    }

    /** Terminate the shared worker; the next compressed load starts a new one. */
    public static dispose(): void {
        const worker = this._worker;
        this._worker = null;
        worker?.then(w => w.terminate(), () => { });
        this._pending.forEach(p => p.reject(new Error('EXT_meshopt_compression: decoder disposed')));
        this._pending.clear();
    }

    private static initWorker(): Promise<Worker> {
        if (!this._worker) {
            const pending = this._pending;
            const created = this._worker = new FileLoader().loadTxt(this.decoderPath).then(ret => {
                const blob = new Blob([ret['data'], '\n', `(${meshoptDecoderWorker})()`], { type: 'application/javascript' });
                const url = URL.createObjectURL(blob);
                const worker = new Worker(url);
                URL.revokeObjectURL(url);
                worker.onmessage = e => {
                    const msg = e.data;
                    const request = pending.get(msg.id);
                    if (!request) return;
                    pending.delete(msg.id);
                    if (msg.error) request.reject(new Error('EXT_meshopt_compression: ' + msg.error));
                    else request.resolve(msg.buffer);
                };
                // A decoder script that does not load (a 404 page served as 200, an ES module
                // build) answers nothing: fail what waits instead of leaving the load hanging.
                worker.onerror = e => {
                    e.preventDefault?.();
                    const error = new Error(`EXT_meshopt_compression: the decoder at ${this.decoderPath} failed: ${e.message || 'script error'}`);
                    pending.forEach(p => p.reject(error));
                    pending.clear();
                    worker.terminate();
                    if (this._worker === created) this._worker = null;
                };
                return worker;
            });
            // a failed download must not poison later loads
            created.catch(() => { if (this._worker === created) this._worker = null; });
        }
        return this._worker;
    }
}

function meshoptDecoderWorker() {
    onmessage = e => {
        const msg = e.data;
        // @ts-ignore
        const decoder = MeshoptDecoder;         // not defined when the script is not the decoder: the worker's onerror reports it
        decoder.ready.then(() => {
            const target = new Uint8Array(msg.count * msg.size);
            decoder.decodeGltfBuffer(target, msg.count, msg.size, msg.source, msg.mode, msg.filter);
            // @ts-ignore
            postMessage({ id: msg.id, buffer: target.buffer }, [target.buffer]);
        }).catch(error => {
            // @ts-ignore
            postMessage({ id: msg.id, error: String(error && error.message || error) });
        });
    };
}
