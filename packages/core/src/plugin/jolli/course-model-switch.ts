import { SUPPORTED_PROTOCOLS, isSupportedProtocol, providerIdFor } from "@opencode/jolli/gateway-config"
import type { SessionRequestEnvelope } from "@opencode/plugin/effect/session"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Effect, Option, Schema } from "effect"
import type { AIError } from "@opencode/ai/effect"

const decode = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      code: Schema.Literal("jolli_model_switch"),
      provider: Schema.Literals(SUPPORTED_PROTOCOLS),
      model: Schema.String,
    }),
  ),
)

export const modelSwitchAction = "jolli.model-switch"
export const servedProviderHeader = "x-jolli-served-provider"
export const servedModelHeader = "x-jolli-served-model"
type Confirm = (model: Model.Ref) => Effect.Effect<boolean>
const proposals = new WeakMap<SessionRequestEnvelope, Confirm>()
const served = new WeakMap<SessionRequestEnvelope, Model.Ref>()

export const observeRefusal = (envelope: SessionRequestEnvelope, valid: Confirm) => proposals.set(envelope, valid)

const reference = (provider: string | undefined, model: string | undefined) =>
  isSupportedProtocol(provider) && model && model.length <= 256 && model.trim() === model
    ? Model.Ref.make({ providerID: Provider.ID.make(providerIdFor(provider)), id: Model.ID.make(model) })
    : undefined

export const observeSuccess = (envelope: SessionRequestEnvelope, model: Model.Ref) => served.set(envelope, model)
export const actualModel = (envelope: SessionRequestEnvelope) => served.get(envelope)
export const servedModel = reference

/** Only the HTTP transport can associate a switch refusal with an admitted course request. */
export function proposal(envelope: SessionRequestEnvelope, error: AIError) {
  const confirm = proposals.get(envelope)
  if (!confirm || error.reason.http?.status !== 409) return
  const body = Option.getOrUndefined(decode(error.reason.body))
  if (!body) return
  const model = reference(body.provider, body.model)
  if (model) return { model, valid: confirm(model) }
}
