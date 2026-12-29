import { expect, test } from "bun:test"
import path from "node:path"
import { Brand } from "@opencode/util/brand"
import { mergePluginTargets } from "../src/plugin/discovery"
import { localPlugins } from "../src/project-trust"
import { createApi, createFetch, json } from "./fixture/tui-client"

test("loads project plugins only after a clear answer that the server runs the project's code", async () => {
  const user = [path.join("/config", "plugins")]
  const answer = (response: () => Response | Promise<Response>, timeout?: number) =>
    localPlugins(
      createApi(
        createFetch((url) => (url.pathname === "/api/experimental/project-trust" ? response() : undefined)).fetch,
      ),
      "/project",
      "/config",
      timeout,
    )
  const reads = (data: object) =>
    answer(() =>
      json({ location: { directory: "/project" }, data: { available: true, declined: false, items: [], ...data } }),
    )

  expect(await reads({ active: "plain", state: "plain" })).toMatchObject({ trusted: true, retry: false })
  expect(await reads({ active: "trusted", state: "trusted" })).toEqual({
    trusted: true,
    retry: false,
    directories: [...user, path.join("/project", `.${Brand.bin}`, "plugins")],
  })
  const refused = { trusted: false, retry: false, directories: user }
  expect(await reads({ active: "restricted", state: "restricted" })).toEqual(refused)
  expect(await reads({ active: "trusted", state: "restricted", problem: { reason: "unreadable" } })).toEqual(refused)
  expect(await answer(() => new Response(null, { status: 404 }))).toEqual(refused)
  expect(await localPlugins(undefined, "/project", "/config")).toEqual(refused)
  const late = () => new Promise<Response>((_, reject) => setTimeout(() => reject(new Error("Aborted")), 50))
  expect(await answer(late, 10)).toEqual({ ...refused, retry: true })
})

test("deduplicates equivalent local plugin targets while retaining the final source", () => {
  const directory = "/project"
  const discovered = { entry: "/project/.opencode/plugins/example", install: true, optional: true }
  const server = { entry: "./.opencode/plugins/example", install: false, optional: true }

  expect(mergePluginTargets([discovered, server], directory)).toEqual([server])
})

test("preserves the first target position when a later source overrides it", () => {
  const first = { entry: "example", install: true, optional: true }
  const other = { entry: "other", install: true, optional: true }
  const configured = { entry: { package: "example", options: { enabled: true } }, install: true, optional: false }

  expect(mergePluginTargets([first, other, configured], "/project")).toEqual([configured, other])
})
