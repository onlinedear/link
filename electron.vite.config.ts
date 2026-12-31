import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import { rendererAlias, rendererPlugins, sharedAlias } from './vite.shared.mts'

export default defineConfig({
  main: {
    resolve: { alias: sharedAlias },
    // The ACP SDK ships ESM only; bundle it so the CJS main bundle never has to require() it.
    build: { minify: true, externalizeDeps: { exclude: ['@agentclientprotocol/sdk'] } }
  },
  preload: {
    resolve: { alias: sharedAlias },
    build: {
      minify: true,
      rollupOptions: {
        input: {
          index: resolve('src/preload/index.ts'),
          updateWindow: resolve('src/preload/updateWindow.ts')
        }
      }
    }
  },
  renderer: {
    resolve: { alias: rendererAlias },
    plugins: rendererPlugins(),
    build: {
      minify: true,
      rollupOptions: {
        input: {
          index: resolve('src/renderer/index.html'),
          'update-window': resolve('src/renderer/update-window.html')
        }
      }
    }
  }
})
