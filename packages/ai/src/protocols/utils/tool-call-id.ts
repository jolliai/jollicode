/**
 * The tool call IDs an encoder writes into a request. Jolli's tool report names each result by the ID its request
 * carries, so it calls these rather than repeating them: a copy that drifted would name calls the gateway never saw.
 */
export * as ToolCallID from "./tool-call-id.js"

type Model = { readonly id: string; readonly provider: string }

const MISTRAL_FAMILIES = ["mistral", "devstral", "codestral", "pixtral", "mixtral"]

/** Whether OpenAI Chat serves this model as Mistral, which takes nine letters and digits as a call ID. */
export const isMistral = (model: Model) => {
  const modelID = model.id.toLowerCase()
  return MISTRAL_FAMILIES.some((family) => modelID.includes(family))
}

/**
 * Blacklist: Gemini 1.x/2.x ignore or reject explicit function call ids, so their requests carry none. Every other
 * model id (Gemini 3+, gemma, anything unrecognized) gets them.
 */
export const omitsGeminiCallIDs = (modelID: string) => {
  const match = /^gemini(?:-live)?-(\d+)/i.exec(modelID)
  return match !== null && Number(match[1]) < 3
}

/**
 * The call ID Gemini writes for this model: none for one that omits them, as the gateway then pairs results by name
 * and order under IDs of its own.
 */
export function gemini(model: Model): (id: string) => string | undefined {
  if (omitsGeminiCallIDs(model.id)) return () => undefined
  return (id) => id
}

/** Anthropic Messages takes only letters, digits, `_` and `-` in a tool use ID. */
export const anthropic = (id: string) => id.replace(/[^a-zA-Z0-9_-]/g, "_")

/** The call ID OpenAI Chat writes for this model. OpenAI and Azure refuse IDs longer than 40 characters. */
export function openAIChat(model: Model): (id: string) => string {
  const modelID = model.id.toLowerCase()
  if (isMistral(model))
    return (id) =>
      id
        .replace(/[^a-zA-Z0-9]/g, "")
        .slice(0, 9)
        .padEnd(9, "0")
  if (modelID.includes("claude")) return anthropic
  if (model.provider === "openai" || model.provider === "azure" || modelID.startsWith("openai/"))
    return (id) => id.slice(0, 40)
  return (id) => id
}
