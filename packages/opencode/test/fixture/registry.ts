import { $ } from "bun"
import { Effect } from "effect"
import path from "path"
import { tmpdir } from "./fixture"

/** An npm registry with one version of the plugin package. `serve` runs before each answer and can refuse it. */
export const registry = (serve: () => Promise<boolean> = async () => true) =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
    )
    const name = "@opencode-ai/plugin"
    yield* Effect.promise(async () => {
      await Bun.write(
        path.join(tmp.path, "package/package.json"),
        JSON.stringify({ name, version: "1.0.0", main: "index.js" }),
      )
      await Bun.write(path.join(tmp.path, "package/index.js"), "module.exports = {}\n")
      await $`tar -czf plugin.tgz package`.cwd(tmp.path).quiet()
    })
    // The test setup keeps npm offline. These projects name the server below as their registry.
    const offline = process.env["npm_config_offline"]
    yield* Effect.acquireRelease(
      Effect.sync(() => delete process.env["npm_config_offline"]),
      () => Effect.sync(() => (process.env["npm_config_offline"] = offline)),
    )
    const requests: string[] = []
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          port: 0,
          async fetch(request) {
            // npm also posts an audit, which a registry may not support.
            if (request.method !== "GET") return new Response("{}", { status: 404 })
            const url = new URL(request.url)
            requests.push(url.pathname)
            if (!(await serve())) return new Response("{}", { status: 404 })
            if (url.pathname.endsWith(".tgz")) return new Response(Bun.file(path.join(tmp.path, "plugin.tgz")))
            return Response.json({
              name,
              "dist-tags": { latest: "1.0.0" },
              versions: { "1.0.0": { name, version: "1.0.0", dist: { tarball: `${url.origin}/plugin.tgz` } } },
            })
          },
        }),
      ),
      (server) => Effect.promise(() => server.stop(true)),
    )
    return {
      url: `http://localhost:${server.port}/`,
      requests,
      npmrc: `registry=http://localhost:${server.port}/\ncache=${path.join(tmp.path, "cache")}\nfetch-retries=0\n`,
    }
  })
