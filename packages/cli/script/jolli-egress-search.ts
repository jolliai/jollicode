import type { OpenCodeClient } from "@opencode/client"
import assert from "node:assert/strict"
import path from "node:path"

const provider = "jolli-loopback-search"

/** Only for an isolated JOLLICODE_CONFIG_DIR. Keep real search traffic out of the fixture. */
export async function installSearch(configDir: string, endpoint: URL) {
  assert(["127.0.0.1", "[::1]", "localhost"].includes(endpoint.hostname))
  await Bun.write(path.join(configDir, "config.json"), JSON.stringify({ websearch: { provider } }))
  await Bun.write(
    path.join(configDir, "plugins", `${provider}.js`),
    `export default {
      id: "${provider}",
      async setup(ctx) {
        await ctx.websearch.transform(editor => editor.add({
          id: "${provider}",
          name: "Jolli loopback search",
          async execute(input, { signal }) {
            const url = ${JSON.stringify(endpoint.href)}
            const response = await fetch(url, { method: "POST", body: input.query, redirect: "error", signal })
            if (!response.ok) throw new Error("Loopback search failed")
            return [{ url, content: await response.text(), time: {} }]
          }
        }))
      }
    }`,
  )
}

export async function waitForSearch(client: OpenCodeClient, directory: string) {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const providers = await client.websearch.providers({ location: { directory } })
    if (providers.data.some((item) => item.id === provider)) return
    await Bun.sleep(50)
  }
  throw new Error("Timed out waiting for the loopback search provider")
}
