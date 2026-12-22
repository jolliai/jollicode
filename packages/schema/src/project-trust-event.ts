export * as ProjectTrustEvent from "./project-trust-event"

import { Schema } from "effect"
import { Event } from "./event"

/** The trust of a project may have changed. Ask for it again. */
export const Updated = Event.define({
  type: "project.trust.updated",
  schema: { directory: Schema.String },
})

/** Loading a project takes a while: another process may still be changing it, or its dependencies are installed. */
export const Preparing = Event.define({
  type: "project.preparing",
  schema: { directory: Schema.String, step: Schema.Literals(["checking", "installing", "done"]) },
})

export const Definitions = Event.inventory(Updated, Preparing)
