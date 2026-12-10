import { existsSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import tailwindcss from "@tailwindcss/vite"
import { defineConfig, parseAst, searchForWorkspaceRoot, type Plugin } from "vite"
import solid from "vite-plugin-solid"
import { storyIndex } from "./src/index-plugin"

// The standalone Lab and the isolated story frames share the same mock runtime.
const here = path.dirname(fileURLToPath(import.meta.url))
const packages = path.resolve(here, "..")
const app = path.resolve(packages, "app/src")
const mocks = path.resolve(here, "mocks")
const roots = ["ui", "session-ui", "app", "gui-plugins"].map((name) => path.resolve(packages, name, "src"))

// Component tests import real modules by URL (`source("../src/…")`, `new URL("./x.fixture.tsx", import.meta.url)`),
// past the mock aliases. Read those paths from the specs so the dependency optimizer crawls exactly what they load.
const componentTestModules = readdirSync(packages)
  .map((name) => path.join(packages, name, "component-tests"))
  .filter((dir) => existsSync(dir))
  .flatMap((dir) =>
    readdirSync(dir, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".spec.ts"))
      .flatMap((file) =>
        Array.from(readFileSync(path.join(dir, file), "utf8").matchAll(/["'](\.{1,2}\/[^"']+\.tsx?)["']/g), (match) =>
          path.resolve(dir, path.dirname(file), match[1]!),
        ),
      ),
  )

const entry = (file: string) => path.relative(here, file).replaceAll("\\", "/")

export default defineConfig({
  plugins: [solid(), tailwindcss(), storyIndex(roots), storyReady()],
  publicDir: path.resolve(packages, "app/public"),
  optimizeDeps: {
    // Vite finds a dependency on its first import and reloads every open page, which would abort a component test
    // mid-import. Crawl the Lab pages, the workers (the scan does not follow `new Worker(new URL(…))`), the modules the
    // component tests load, and the frame, so the first browser request never discovers a new dependency.
    entries: [
      "../{ui,session-ui,app,gui-plugins}/src/**/*.{lab.tsx,worker.ts}",
      ...new Set(componentTestModules.map(entry)),
      "index.html",
    ],
  },
  resolve: {
    dedupe: ["solid-js", "solid-js/web", "@solidjs/meta", "@tanstack/solid-query"],
    // Stories render without a server, router or project: these modules give them fixed data instead.
    alias: [
      { find: "@solidjs/router", replacement: path.resolve(mocks, "solid-router.tsx") },
      { find: /^@\/providers\/models\/selection$/, replacement: path.resolve(mocks, "app/context/local.ts") },
      { find: /^@\/workspaces\/files\/model$/, replacement: path.resolve(mocks, "app/context/file.ts") },
      { find: /^@\/shell\/state\/layout$/, replacement: path.resolve(mocks, "app/context/layout.ts") },
      { find: /^@\/workspaces\/location$/, replacement: path.resolve(mocks, "app/context/location.ts") },
      { find: /^@\/composer\/comments$/, replacement: path.resolve(mocks, "app/context/comments.ts") },
      { find: /^@\/shell\/commands\/command$/, replacement: path.resolve(mocks, "app/context/command.ts") },
      { find: /^@\/runtime\/platform\/platform$/, replacement: path.resolve(mocks, "app/context/platform.ts") },
      { find: /^@\/runtime\/server\/sync$/, replacement: path.resolve(mocks, "app/context/server-sync.ts") },
      { find: /^@\/runtime\/server\/client$/, replacement: path.resolve(mocks, "app/context/server-sdk.ts") },
      { find: /^@\/runtime\/server\/current$/, replacement: path.resolve(mocks, "app/context/server-current.tsx") },
      { find: /^@\/providers\/catalog\/providers$/, replacement: path.resolve(mocks, "app/hooks/use-providers.ts") },
      {
        find: /^@\/providers\/models\/unpaid$/,
        replacement: path.resolve(mocks, "app/components/dialog-select-model-unpaid.tsx"),
      },
      { find: "@", replacement: app },
    ],
  },
  worker: {
    format: "es",
  },
  server: {
    host: "127.0.0.1",
    fs: {
      allow: [searchForWorkspaceRoot(process.cwd()), packages],
    },
  },
})

function storyReady(): Plugin {
  return {
    name: "opencode:story-ready",
    configureServer(server) {
      const state: { status: "warming" | "ready" | "failed" } = { status: "warming" }
      server.middlewares.use("/__ready", (_request, response) => {
        response.writeHead(state.status === "ready" ? 200 : 503, {
          "Content-Type": "text/plain",
          "Cache-Control": "no-store",
        })
        response.end(state.status)
      })
      server.httpServer?.once("listening", () => {
        const address = server.httpServer?.address()
        if (!address || typeof address === "string") {
          state.status = "failed"
          server.config.logger.error("Story frame warmup requires a TCP HTTP server")
          return
        }
        const origin = `http://127.0.0.1:${address.port}`
        const seen = new Set<string>()
        // Serving HTML does not mean the common frame and session preview are compiled. Prepare
        // these shared harness graphs at startup; individual story imports remain lazy.
        // Follow the browser's HTTP path so Vite handles virtual IDs, CSS and optimized dependencies.
        void prepare([
          new URL("/src/frame.tsx", origin),
          new URL(`/@fs${new URL("../app/src/session/story-model.tsx", import.meta.url).pathname}`, origin),
        ]).then(
          () => {
            state.status = "ready"
            server.config.logger.info("Story frame ready")
          },
          (error) => {
            state.status = "failed"
            server.config.logger.error(`Story frame warmup failed: ${String(error)}`)
          },
        )

        async function prepare(urls: URL[]): Promise<void> {
          const pending = [...new Map(urls.map((url) => [url.href, url])).values()].filter((url) => !seen.has(url.href))
          if (!pending.length) return
          // A cold graph contains hundreds of modules. Bound HTTP/transform work so readiness
          // checks and dependency optimization can still run on a two-core test runner.
          const batch = pending.slice(0, 8)
          batch.forEach((url) => seen.add(url.href))
          const imports = await Promise.all(
            batch.map(async (url) => {
              const response = await fetch(url)
              if (!response.ok) throw new Error(`Could not prepare story frame module: ${url} (${response.status})`)
              return parseAst(await response.text()).body.flatMap((statement) => {
                if (
                  statement.type !== "ImportDeclaration" &&
                  statement.type !== "ExportNamedDeclaration" &&
                  statement.type !== "ExportAllDeclaration"
                )
                  return []
                const source = statement.source?.value
                if (typeof source !== "string" || (!source.startsWith("/") && !source.startsWith("."))) return []
                const resolved = new URL(source, url)
                return resolved.origin === origin ? [resolved] : []
              })
            }),
          )
          await prepare([...pending.slice(batch.length), ...imports.flat()])
        }
      })
    },
  }
}
