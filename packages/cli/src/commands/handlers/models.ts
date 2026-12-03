import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/effect/service"
import { Clock, Effect } from "effect"
import { EOL } from "node:os"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"
import { ServerConnection } from "../../services/server-connection"
import {
  expectedCatalogs,
  loadFlags,
  request,
  waitForModelCatalog,
  waitForPlugins,
} from "../../services/plugin-startup"

export default Runtime.handler(
  Commands.commands.models,
  Effect.fn("cli.models")(function* () {
    const server = yield* ServerConnection.resolve()
    const client = OpenCode.make({
      baseUrl: server.endpoint.url,
      headers: Service.headers(server.endpoint),
    })
    const location = { directory: process.cwd() }
    // Every directory here is optional and bounds itself by this deadline, so listing never fails on a slow one.
    const deadline = (yield* Clock.currentTimeMillis) + 20_000
    yield* waitForPlugins(client, location.directory)
    const config = yield* request((signal) => client.config.get({ location }, { signal }))
    const flags = yield* loadFlags(client, location)
    const integrations = yield* request((signal) => client.integration.list({ location }, { signal }))
    const targets = [
      ...expectedCatalogs(config, { all: true, flags }),
      ...integrations.data
        .filter((integration) => integration.experimental?.modelCatalog)
        .map((integration) => ({ integrationID: integration.id })),
    ]
    yield* Effect.forEach(targets, (target) =>
      waitForModelCatalog(client, { ...target, location, deadline, required: false }),
    )
    const response = yield* request((signal) => client.model.list({ location }, { signal }))
    const models = response.data
      .map((model) => `${model.providerID}/${model.id}`)
      .toSorted((a, b) => a.localeCompare(b))
    if (models.length > 0) process.stdout.write(models.join(EOL) + EOL)
  }),
)
