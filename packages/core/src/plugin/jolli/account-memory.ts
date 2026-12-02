export * as JolliAccountMemory from "./account-memory.js"

import { Context, Layer } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { createAssignmentCache } from "@opencode/jolli/assignment-cache"
import { createClosedAssistants } from "@opencode/jolli/closed-assistants"

export class Service extends Context.Service<
  Service,
  {
    readonly assignments: ReturnType<typeof createAssignmentCache>
    readonly closedAssistants: ReturnType<typeof createClosedAssistants>
    readonly reset: () => void
  }
>()("@opencode/JolliAccountMemory") {}

export const node = makeGlobalNode({
  service: Service,
  layer: Layer.sync(Service, () => {
    const assignments = createAssignmentCache()
    const closedAssistants = createClosedAssistants()
    return {
      assignments,
      closedAssistants,
      reset() {
        assignments.reset()
        closedAssistants.reset()
      },
    }
  }),
  deps: [],
})
