import type { CourseBinding } from "./binding.js"
import { projectCatalog } from "./catalog.js"
import { Lookup } from "./lookup.js"

export type Input = {
  readonly snapshot: Parameters<typeof projectCatalog>[0] | undefined
  readonly binding: CourseBinding
  readonly now: string
}

/** Select only an assistant belonging to the bound course; credential and snapshot IO stay in Core. */
export function assistantIn(input: Input) {
  if (!input.snapshot) return undefined
  const assistant = Lookup.assistantById(projectCatalog(input.snapshot, input.now), input.binding.assistantId)
  return assistant?.courseId === input.binding.courseId ? assistant : undefined
}

export const resolve = (input: Input) => assistantIn(input)?.guardrails
export const opensConversation = (input: Input) => assistantIn(input)?.opensConversation

export * as JolliCourseGuardrails from "./course-guardrails.js"
