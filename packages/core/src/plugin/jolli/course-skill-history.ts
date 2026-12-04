export * as JolliCourseSkillHistory from "./course-skill-history.js"

import { CourseSkillHistory } from "@opencode/jolli/skill-history"
import type { Jolli } from "@opencode/schema/jolli"
import type { SessionMessage } from "@opencode/schema/session-message"

const courseResult = (part: SessionMessage.AssistantContent) =>
  part.type === "tool" &&
  part.name === "skill" &&
  part.executed !== true &&
  part.state.status === "completed" &&
  part.state.metadata?.source === "course"
    ? part.state
    : undefined

/** Includes old versions of the same skill, even when they are absent from the current request header. */
export function references(messages: ReadonlyArray<SessionMessage.MediaInfo>) {
  return messages.flatMap((message) => {
    if (message.type === "compaction") return CourseSkillHistory.read(message.metadata)
    if (message.type !== "assistant") return []
    return message.content.flatMap((part) => {
      if (part.type !== "tool") return []
      return (courseResult(part)?.content ?? []).flatMap((item) =>
        item.type === "text"
          ? CourseSkillHistory.parse(item.text).filter((ref) => CourseSkillHistory.callID(ref) === part.id)
          : [],
      )
    })
  })
}

export function read(messages: ReadonlyArray<SessionMessage.Info>) {
  return CourseSkillHistory.merge([references(messages)])
}

export function restore(
  messages: ReadonlyArray<SessionMessage.Info>,
  copies: ReadonlyMap<number, Jolli.CourseSkillReference>,
  prefix: string,
) {
  return messages.map((message): SessionMessage.Info => {
    if (message.type === "compaction") {
      const refs = CourseSkillHistory.read(message.metadata)
      if (refs.length === 0) return message
      return {
        ...message,
        metadata: {
          ...message.metadata,
          ...CourseSkillHistory.metadata(
            refs.map((ref) => {
              const copy = copies.get(ref.messageId)
              return copy ? CourseSkillHistory.carry(copy, ref) : ref
            }),
          ),
        },
      }
    }
    if (message.type !== "assistant" || !message.id.startsWith(prefix)) return message
    const content = message.content.map((part): SessionMessage.AssistantContent => {
      const state = courseResult(part)
      if (!state || part.type !== "tool") return part
      const remap = (item: (typeof state.content)[number]) => {
        if (item.type !== "text") return item
        const [ref] = CourseSkillHistory.parse(item.text)
        const copy = ref && CourseSkillHistory.callID(ref) === part.id ? copies.get(ref.messageId) : undefined
        return copy ? { ...item, text: JSON.stringify(CourseSkillHistory.carry(copy, ref)) } : item
      }
      return {
        ...part,
        state: {
          ...state,
          content: [remap(state.content[0]), ...state.content.slice(1).map(remap)],
        },
      }
    })
    return { ...message, content }
  })
}

export function checkpoint(messages: ReadonlyArray<SessionMessage.Info>) {
  const references = read(messages)
  return references.length === 0 ? undefined : CourseSkillHistory.metadata(references)
}
