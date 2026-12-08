/**
 * THE TASK TOOL'S OWN FAILURES, apart from the tool so that what reads them — tool activity's status rule — does not
 * load the tool and everything it runs.
 */
export * as TaskError from "./task-error"

import { Schema } from "effect"

/**
 * The subagent's job was cancelled before it finished. A job is cancelled only on purpose: a cancel of the session
 * that started it, a cancel of the child session itself, or the task call's own release once it was interrupted.
 *
 * ⚠ CANCELLED IS NOT FAILED. A cancel of the parent session stops its background jobs before it interrupts the run,
 * so the task call sees this error before any interrupt reaches it; tool activity reports it as interrupted.
 */
export class Cancelled extends Schema.TaggedErrorClass<Cancelled>()("TaskCancelledError", {}) {
  override get message() {
    return "Task cancelled"
  }
}
