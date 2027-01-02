export * as JolliCourseOwnerKey from "./course-owner-key.js"

import type { Session } from "@opencode/schema/session"

export const prefix = "jolli:course-owner:"
export const key = (sessionID: Session.ID) => `${prefix}${sessionID}`
