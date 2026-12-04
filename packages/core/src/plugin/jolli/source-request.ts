export * as JolliSourceRequest from "./source-request.js"

import { Context, type Effect } from "effect"
import type { Session } from "@opencode/schema/session"
import type { AccountIdentity } from "./gateway-auth.js"

/** Only a live, settled course answer can authorize this auxiliary request. */
export const Current = Context.Reference<
  | {
      readonly sessionID: Session.ID
      readonly identity: AccountIdentity
      readonly valid: Effect.Effect<boolean>
    }
  | undefined
>("@opencode/JolliCourseSources/Request", { defaultValue: () => undefined })
