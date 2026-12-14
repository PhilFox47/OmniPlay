import { defineConfig } from 'vite'
import { runtimeModules } from '../tools/static-runtime-modules.mjs'
import { fileURLToPath } from 'node:url'
export default defineConfig({
  root: fileURLToPath(new URL('../', import.meta.url)),
  base: './', publicDir: false,
  define: { __VN_RUNTIME_BUILD_ID__: JSON.stringify('omniplay-artemis-lab') },
  plugins: [runtimeModules()],
  build: {
    target: 'es2022', outDir: 'omniplay-lab-site', emptyOutDir: true,
    modulePreload: { resolveDependencies: (_filename, deps, {hostId}) => /worker/i.test(hostId) ? [] : deps },
    rolldownOptions: { input: ['omniplay-lab/index.html'] },
  },
})
