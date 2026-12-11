import { defineConfig } from 'vite'

const path = require('path')
// The builder without the engine, next to the main bundle (which is built first).
export default defineConfig({
    build: {
        target: 'esnext',
        emptyOutDir: false,
        lib: {
            entry: path.resolve('builder.ts'),
            formats: ['es'],
            fileName: () => 'builder.es.js'
        }
    }
})
