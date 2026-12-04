import { Clock, Effect } from "effect"
import type { SessionTargetPreparation } from "../session-target"
import { expectedCatalogs, loadFlags, request, waitForModelCatalog, waitForPlugins } from "../services/plugin-startup"

export const prepareRunTarget = Effect.fn("cli.run.prepareTarget")(function* (
  input: Parameters<SessionTargetPreparation>[0],
) {
  // Optional catalog waits share this budget, so one can expire without failing the run; a required one has its own.
  const deadline = (yield* Clock.currentTimeMillis) + 20_000
  yield* waitForPlugins(input.client, input.location.directory)
  const flags = yield* loadFlags(input.client, input.location)
  if (input.model) {
    yield* waitForModelCatalog(input.client, {
      location: input.location,
      providerID: input.model.providerID,
      deadline,
      flags,
    })
    return { model: input.model, agent: input.agent }
  }
  const config = yield* request((signal) => input.client.config.get({ location: input.location }, { signal }))
  const agents = yield* request((signal) => input.client.agent.list({ location: input.location }, { signal }))
  const agentID =
    input.agent ??
    config.filter((entry) => entry.type === "document").findLast((entry) => entry.info.default_agent)?.info
      .default_agent ??
    "build"
  const providerID = agents.data.find((agent) => agent.id === agentID)?.model?.providerID
  const required = Boolean(
    providerID ||
      config.some((entry) => entry.type === "document" && (entry.info.agents?.[agentID]?.model || entry.info.model)),
  )
  yield* Effect.forEach(expectedCatalogs(config, { providerID, agent: agentID, flags }), (target) =>
    waitForModelCatalog(input.client, { ...target, location: input.location, deadline, flags, required }),
  )
  // Keep the server's agent-model preference and dynamic default selection; do not pin it on the Session.
  yield* request((signal) => input.client.model.default({ location: input.location }, { signal }))
  return { model: input.model, agent: input.agent }
})
