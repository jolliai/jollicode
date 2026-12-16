import { Service, type Endpoint } from "@opencode/client/effect/service"
import { ClientError, OpenCode, type OpenCodeClient } from "@opencode/client/promise"
import type { MiniFrontendInput } from "@opencode/tui/mini"
import { noTimeoutFetch } from "@opencode/util/no-timeout-fetch"
import { setTimeout } from "node:timers/promises"
import { readStdin } from "./util/io"
import { createMiniHost, INTERACTIVE_INPUT_ERROR, usingInteractiveStdin } from "./mini-host"
import { ManagedLauncher } from "./services/managed-launcher"
import { parseSessionTargetModel, resolveSessionTarget, type SessionTargetPreparation } from "./session-target"

export type MiniCommandInput = {
  server: {
    endpoint: Endpoint
    fetch?: typeof fetch
    onStreamChange?: (active: boolean) => void
    environment?: Readonly<Record<string, string>>
    reconnect?: (signal: AbortSignal) => Promise<Endpoint>
    reconnectTarget?: (signal: AbortSignal) => Promise<Endpoint>
  }
  continue?: boolean
  session?: string
  fork?: boolean
  model?: string
  agent?: string
  prompt?: string
  replay?: boolean
  replayLimit?: number
  demo?: boolean
  tuiConfig?: MiniFrontendInput["tuiConfig"]
  config?: MiniFrontendInput["config"]
  paths: { home: string; state: string; log: string }
}

class MiniInputError extends Error {}

export async function runMini(input: MiniCommandInput) {
  try {
    validate(input)
    await usingInteractiveStdin(async (terminal) => {
      const initialInput = mergeInput(process.stdin.isTTY ? undefined : await readStdin(), input.prompt)
      const frontendTask = import("@opencode/tui/mini")
      const directory = process.cwd()
      const { reconnectTarget, ...connection } = createMiniConnection(input.server, input.agent)
      const requested = parseModel(input.model)
      const model = requested ? { providerID: requested.providerID, modelID: requested.id } : undefined
      const prepare = prepareTarget(input.agent)
      const resolveTarget = async (initial: OpenCodeClient, signal: AbortSignal) => {
        const resolved = await resolveMiniTarget({
          sdk: initial,
          reconnect: reconnectTarget,
          signal,
          resolve: (client) =>
            resolveSessionTarget({
              client,
              location: { directory },
              continue: input.continue,
              session: input.session,
              fork: input.fork,
              model: requested,
              agent: input.agent,
              environment: input.server.environment,
              prepare,
              signal,
            }).catch((error) => {
              if (error instanceof Error && error.message === "Session not found")
                throw new MiniInputError(error.message)
              throw error
            }),
        })
        const target = resolved.value
        return {
          sdk: resolved.sdk,
          sessionID: target.session.id,
          sessionTitle: target.session.title,
          location: target.location,
          model: target.model ? { providerID: target.model.providerID, modelID: target.model.id } : undefined,
          variant: target.model?.variant,
          agent: target.agent,
          resume: target.resume,
        }
      }
      const frontend = await frontendTask
      return frontend.runMiniFrontend({
        host: createMiniHost({ terminal, directory, paths: input.paths }),
        ...connection,
        directory,
        target: resolveTarget,
        agent: input.agent,
        model,
        variant: requested?.variant,
        files: [],
        initialInput,
        replay: input.replay ?? true,
        replayLimit: input.replayLimit,
        demo: input.demo,
        tuiConfig: input.tuiConfig,
        config: input.config,
      })
    })
  } catch (error) {
    if (error instanceof MiniInputError || (error instanceof Error && error.message === INTERACTIVE_INPUT_ERROR))
      fail(error.message)
    throw error
  }
}

/** @internal Exported for CLI boundary tests. */
export function createMiniConnection(input: MiniCommandInput["server"], agent?: string) {
  // Service resolution can predate an arbitrarily long wait for piped input.
  input.onStreamChange?.(false)
  const make = (endpoint: Endpoint) =>
    OpenCode.make({
      baseUrl: endpoint.url,
      headers: Service.headers(endpoint),
      // Session waits can remain idle until background work finishes.
      fetch: input.fetch ?? noTimeoutFetch,
    })
  const reconnect = (resolve: MiniCommandInput["server"]["reconnect"]) =>
    resolve ? async (signal: AbortSignal) => make(await resolve(signal)) : undefined
  return {
    sdk: make(input.endpoint),
    onStreamChange: input.onStreamChange,
    createSession: async (client, next, signal) => {
      const target = await resolveSessionTarget({
        client,
        location: { directory: next.location.directory },
        agent: next.agent,
        environment: input.environment,
        model: next.model
          ? { providerID: next.model.providerID, id: next.model.modelID, variant: next.variant }
          : undefined,
        prepare: prepareTarget(agent),
        signal,
      })
      return {
        sessionID: target.session.id,
        sessionTitle: target.session.title,
        location: target.location,
        model: target.model ? { providerID: target.model.providerID, modelID: target.model.id } : undefined,
        variant: target.model?.variant,
        agent: target.agent,
        resume: false,
      }
    },
    reconnect: reconnect(input.reconnect),
    reconnectTarget: reconnect(input.reconnectTarget),
  } satisfies Pick<MiniFrontendInput, "sdk" | "createSession" | "onStreamChange" | "reconnect"> & {
    reconnectTarget?: MiniFrontendInput["reconnect"]
  }
}

/** @internal Exported for reconnect lifecycle tests. */
export async function resolveMiniTarget<A>(input: {
  sdk: OpenCodeClient
  reconnect?: (signal: AbortSignal) => Promise<OpenCodeClient>
  signal: AbortSignal
  resolve: (sdk: OpenCodeClient) => Promise<A>
}) {
  // Share the retry limit across service discovery and the subsequent read. A
  // successful discovery doesn't imply that the Location request will succeed.
  const retries = 2
  let sdk = input.sdk
  for (let attempt = 0; ; attempt++) {
    if (attempt > 0 && input.reconnect) {
      await setTimeout(250, undefined, { signal: input.signal })
      try {
        sdk = await input.reconnect(input.signal)
      } catch (error) {
        if (error instanceof ManagedLauncher.PolicyError || input.signal.aborted || attempt >= retries) throw error
        continue
      }
    }
    try {
      return { sdk, value: await input.resolve(sdk) }
    } catch (error) {
      if (!(error instanceof ClientError) || error.reason !== "Transport") throw error
      // The SDK wraps a refusal from the guarded fetch as a transport failure.
      if (error.cause instanceof ManagedLauncher.PolicyError) throw error.cause
      if (!input.reconnect || input.signal.aborted || attempt >= retries) throw error
    }
  }
}

export function validateMiniTerminal() {
  if (!process.stdout.isTTY) fail("opencode mini requires a TTY stdout")
}

/** @internal Exported for testing. */
export function mergeInput(piped: string | undefined, prompt: string | undefined) {
  if (!prompt) return piped || undefined
  if (!piped) return prompt
  return piped + "\n" + prompt
}

function validate(input: MiniCommandInput) {
  validateMiniTerminal()
  if (input.replayLimit !== undefined && (!Number.isInteger(input.replayLimit) || input.replayLimit <= 0)) {
    fail("--replay-limit must be a positive integer")
  }
  if (input.fork && !input.continue && !input.session) fail("--fork requires --continue or --session")
}

function parseModel(value?: string) {
  try {
    return parseSessionTargetModel(value)
  } catch {
    throw new MiniInputError("--model must use the format provider/model[#variant]")
  }
}

function prepareTarget(requestedAgent?: string): SessionTargetPreparation {
  return async (input) => ({ model: input.model, agent: requestedAgent ?? input.agent })
}

function fail(message: string): never {
  process.stderr.write(`\x1b[91m\x1b[1mError: \x1b[0m${message}\n`)
  process.exit(1)
}
