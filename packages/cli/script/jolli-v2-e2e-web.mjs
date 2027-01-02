import { createRequire } from "node:module"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
// Run with Node from the jolliedu frontend, in place of its Vite dev command for local E2E.
// Resolve both tools from that checkout so the frontend keeps its own Vite config and dependency versions.
const require = createRequire(resolve("package.json"))
const { createServer } = await import(pathToFileURL(require.resolve("vite")))
const { build } = require("esbuild")
const server = await createServer({
  server: { host: "127.0.0.1", port: 8034, strictPort: true, open: false },
  plugins: [
    {
      name: "jolli-test-dictionaries",
      enforce: "pre",
      async load(id) {
        const file = id.split("?")[0]
        if (!file.endsWith("/.intlayer/main/dictionaries.mjs")) return
        // Chromium can exhaust its request pool when the generated barrel fans out into hundreds
        // of JSON requests during a cold navigation. Keep dictionary changes visible to HMR.
        const bundle = await build({ entryPoints: [file], format: "esm", bundle: true, write: false, metafile: true })
        for (const source of Object.keys(bundle.metafile.inputs)) this.addWatchFile(resolve(source))
        return bundle.outputFiles[0].text
      },
    },
  ],
})
await server.listen()
server.printUrls()
