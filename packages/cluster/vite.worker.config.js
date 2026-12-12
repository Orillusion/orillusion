import { defineConfig } from 'vite'

const path = require('path')
// The module a worker runs to build meshes for its page: the builder, without the engine.
export default defineConfig({
    build: {
        target: 'esnext',
        emptyOutDir: false,
        lib: {
            entry: path.resolve('worker.ts'),
            formats: ['es'],
            fileName: () => 'worker.es.js'
        }
    }
})
