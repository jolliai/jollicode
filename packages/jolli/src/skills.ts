import type { Jolli } from "@opencode/schema/jolli"
import type { JolliApiError } from "./gateway-wire.js"

/** A refusal invalidates selected metadata; transient outages preserve a known snapshot. */
export const isRefused = (error: Pick<JolliApiError, "status">) =>
  error.status !== undefined && [400, 401, 403, 404, 409].includes(error.status)

/** Tool history contains the immutable server snapshot reference, never private instructions. */
export const render = (reference: Jolli.CourseSkillReference) => JSON.stringify(reference)

export * as JolliSkills from "./skills.js"
