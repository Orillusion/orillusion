import { defineConfig } from 'vite'

const path = require('path')
// The simplifier of meshoptimizer for the builder; the library itself stays a dependency.
export default defineConfig({
    build: {
        target: 'esnext',
        emptyOutDir: false,
        lib: {
            entry: path.resolve('meshopt.ts'),
            formats: ['es'],
            fileName: () => 'meshopt.es.js'
        },
        rollupOptions: {
            external: [/^meshoptimizer/]
        }
    }
})
