export * as JolliCourseOwnerKey from "./course-owner-key.js"

import type { Session } from "@opencode/schema/session"

export const key = (sessionID: Session.ID) => `jolli:course-owner:${sessionID}`
