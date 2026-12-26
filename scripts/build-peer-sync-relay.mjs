import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

await build({
  configFile: false,
  root,
  logLevel: 'warn',
  build: {
    ssr: resolve(root, 'src/main/peersync/relay/cli.ts'),
    outDir: resolve(root, 'out/resources'),
    emptyOutDir: false,
    target: 'node18',
    minify: false,
    rollupOptions: {
      output: {
        entryFileNames: 'peer-sync-relay.mjs',
        format: 'es'
      }
    }
  },
  ssr: { noExternal: true }
})
