import type { OpenCodeClient, OpenCodeEvent } from "@opencode/client"
import type { Jolli } from "@opencode/schema/jolli"
import { createHostExtension, emptyHostExtension } from "./host-extension"
import { createClientConnection, createPersistentPtyClient } from "@opencode/client/solid"
import { createGlobalEmitter } from "@solid-primitives/event-bus"
import { createEffect, onCleanup, useContext } from "solid-js"
import { createSimpleContext } from "./helper"
import { createMediaCache } from "../util/media"
import { useLog } from "./log"
import { readIsolation } from "../isolation"

type ManagedService = {
  reconnect: (signal: AbortSignal) => Promise<{ api: OpenCodeClient; url?: string; headers?: Record<string, string> }>
  restart?: (options?: { onReuse?: (version: string | undefined) => void }) => Promise<void>
  onStreamChange?: (active: boolean) => void
}

type ClientEventMap = { [Type in OpenCodeEvent["type"]]: Extract<OpenCodeEvent, { type: Type }> }

export type InteractiveCourseTask = (
  input: Omit<Parameters<OpenCodeClient["rpc"]["call"]>[0], "rpcID" | "method"> & { method: Jolli.CourseTaskMethod },
) => ReturnType<OpenCodeClient["rpc"]["call"]>

export const {
  use: useClient,
  provider: ClientProvider,
  context: ClientContext,
} = createSimpleContext({
  name: "Client",
  init: (props: {
    api: OpenCodeClient
    url?: string
    headers?: Record<string, string>
    service?: ManagedService
    isolation?: {
      readonly active: boolean
      readonly onRestartRequired: () => void
    }
    interactivePrompt?: OpenCodeClient["session"]["prompt"]
    interactiveCommand?: OpenCodeClient["session"]["command"]
    interactivePermissionReply?: OpenCodeClient["permission"]["reply"]
    interactiveTrust?: OpenCodeClient["experimental"]["projectTrust"]["decide"]
    interactiveFormReply?: OpenCodeClient["session"]["form"]["reply"]
    interactiveCourseTask?: InteractiveCourseTask
  }) => {
    const log = useLog({ component: "client" })
    const service = props.service
    const isolation = props.isolation
    const events = createGlobalEmitter<ClientEventMap>()
    let api = props.api
    let url = props.url
    let headers = props.headers
    let persistentPty = url ? createPersistentPtyClient(api, { url }) : undefined
    const media = createMediaCache(() => api)

    const connection = createClientConnection(api, {
      reconnect:
        service || isolation?.active === false
          ? async (signal) => {
              const next = service ? await service.reconnect(signal) : { api, url, headers }
              if (isolation?.active === false) {
                const active = await readIsolation(next.api, signal)
                if (active === undefined) return api
                if (active === true) {
                  if (!signal.aborted) isolation.onRestartRequired()
                  return api
                }
              }
              api = next.api
              if (next.url) url = next.url
              headers = next.headers
              if (url) persistentPty = createPersistentPtyClient(api, { url })
              return api
            }
          : undefined,
      onEvent(event) {
        events.emit(event.type, event)
      },
      log,
    })

    // While no event stream is up, nothing reports an owner change, so the managed transport verifies each request.
    // The effect first runs after mount; requests made before then are verified too.
    const onStreamChange = service?.onStreamChange
    onStreamChange?.(false)
    if (onStreamChange) createEffect(() => onStreamChange(connection.status() === "connected"))

    onCleanup(() => {
      events.clear()
    })

    return {
      get api() {
        return api
      },
      get url() {
        return url
      },
      get headers() {
        return headers
      },
      get persistentPty() {
        if (!persistentPty) throw new Error("Persistent terminal server endpoint is unavailable")
        return persistentPty
      },
      event: {
        on: events.on,
        listen: events.listen,
      },
      connection,
      isolated: isolation?.active ?? true,
      interactivePrompt: props.interactivePrompt,
      interactiveCommand: props.interactiveCommand,
      interactivePermissionReply: props.interactivePermissionReply,
      interactiveTrust: props.interactiveTrust,
      interactiveFormReply: props.interactiveFormReply,
      interactiveCourseTask: props.interactiveCourseTask,
      // JOLLI: extension points filled by builtin feature plugins; see host-extension.tsx.
      hostExtension: createHostExtension(),
      media,
      restart: service?.restart,
    }
  },
})

/** JOLLI: the host extension registry of the client context; see host-extension.tsx. */
export function useHostExtension() {
  return useContext(ClientContext)?.hostExtension ?? emptyHostExtension
}
