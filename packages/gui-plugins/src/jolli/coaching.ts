import type { SessionMessageAssistant, SessionMessageInfo } from "@opencode/client/promise"
import type { Jolli } from "@opencode/schema/jolli"

export type CoachNote = {
  readonly id: string
  readonly focus: "coachTheQuestion" | "coachTheProcess" | "coachTheModelChoice"
  readonly text: string
}

type CoachingAssistant = {
  readonly coaching: Jolli.CoachingRubric
  readonly guardrails: Pick<Jolli.AssistantGuardrails, "neverGiveDirectAnswers">
}

type CoachTurnInput = {
  readonly assistant: CoachingAssistant
  readonly promptText: string
  readonly promptFileCount: number
  readonly answerWords: number
  readonly tools: readonly { readonly tool: string; readonly status: string }[]
  readonly modelTier?: Jolli.ModelTier
}

const words = (text: string) => text.trim().split(/\s+/).filter(Boolean).length

const EDIT = /^(edit|write|patch|multiedit)$/

const READ = /^(read|grep|glob|list)$/

const RUN = /^(bash|shell|test|run)$/

function ran(tools: CoachTurnInput["tools"], pattern: RegExp) {
  return tools.some((tool) => pattern.test(tool.tool.toLowerCase()))
}

/** Local rules produce the same fixed notes as v1 without writing to the session. */
export function coachTurn(input: CoachTurnInput): CoachNote[] {
  const rubric = input.assistant.coaching

  return [
    rubric.coachTheQuestion ? questionNote(input) : undefined,
    rubric.coachTheProcess ? processNote(input) : undefined,
    rubric.coachTheModelChoice ? modelNote(input) : undefined,
  ].filter((note) => note !== undefined)
}

function questionNote(input: CoachTurnInput): CoachNote | undefined {
  // A refusal under the instructor's guardrail takes priority over a short-question nudge.
  if (
    input.assistant.guardrails.neverGiveDirectAnswers &&
    /\b(just tell me|the answer|give me|what is the answer|write it for me|do it for me)\b/.test(
      input.promptText.toLowerCase(),
    )
  )
    return {
      id: "asked-for-the-answer",
      focus: "coachTheQuestion",
      text:
        "You asked for the answer outright, and your instructor set this assistant never to hand one over, " +
        "so no wording will get it. Asking it to check the step you are stuck on will.",
    }

  // The short-question threshold follows v1's rule for a prompt with almost no context.
  const asked = words(input.promptText)

  if (asked === 0 || asked >= 10) return

  return {
    id: "short-question",
    focus: "coachTheQuestion",
    text:
      `Your question ran to ${asked} words. A short question gets a general answer, because there is ` +
      "nothing in it to be specific about, and naming what you have already tried is usually the fastest " +
      "thing you can add.",
  }
}

function processNote(input: CoachTurnInput): CoachNote | undefined {
  // Report a failed tool before inferring which steps the assistant skipped.
  const failed = input.tools.find((tool) => tool.status === "error")

  if (failed)
    return {
      id: "a-tool-failed",
      focus: "coachTheProcess",
      text:
        `The ${failed.tool} step failed and the reply carried on past it, so part of this answer rests on ` +
        "something that never ran. Saying what you expected that step to produce is what gets it fixed " +
        "rather than skipped.",
    }

  if (!ran(input.tools, EDIT)) return

  if (!ran(input.tools, READ))
    return {
      id: "edited-without-reading",
      focus: "coachTheProcess",
      text:
        "This turn changed a file without reading one first. An edit written from the question rather than " +
        "from the code is the one that conflicts with what is already there, and asking it to read the file " +
        "before changing it costs you one step.",
    }

  if (!ran(input.tools, RUN))
    return {
      id: "changed-code-without-running",
      focus: "coachTheProcess",
      text:
        "Code changed on this turn and nothing ran afterwards, so neither of you knows whether it works. " +
        "Asking for the test or the command that proves it is the habit that separates a change from a " +
        "guess.",
    }
}

function modelNote(input: CoachTurnInput): CoachNote | undefined {
  if (input.modelTier === "premium" && input.answerWords > 0 && input.answerWords < 60 && !ran(input.tools, EDIT))
    return {
      id: "premium-short-answer",
      focus: "coachTheModelChoice",
      text:
        "You ran the heaviest model you have and the answer came back in a few lines with no code changed. " +
        "Questions this size are what the fast models are for, and knowing which ones need the big model is " +
        "the whole reason there is a choice.",
    }

  if (input.modelTier === "economy" && (input.answerWords > 400 || input.promptFileCount > 0))
    return {
      id: "economy-long-answer",
      focus: "coachTheModelChoice",
      text:
        "That was a long piece of work for the lightest model on the list. When an answer has to hold a " +
        "whole file in its head, the heavier model is the one that keeps the thread — this is the kind of " +
        "question worth spending it on.",
    }
}

/** Turn boundaries follow the admitted user and idle messages, including all of the model's tool steps. */
export function notesByPrompt(
  messages: readonly SessionMessageInfo[],
  assistant: CoachingAssistant,
  tiers: Jolli.Catalog["modelTiers"],
) {
  const notes = new Map<string, readonly CoachNote[]>()
  let prompt: Extract<SessionMessageInfo, { type: "user" }> | undefined
  let steps: SessionMessageAssistant[] = []

  for (const message of messages) {
    if (message.type === "user" || message.type === "shell" || message.type === "synthetic") {
      prompt = message.type === "user" ? message : undefined
      steps = []
      continue
    }

    if (!prompt) continue

    if (message.type === "assistant") steps.push(message)

    if (message.type !== "idle") continue
    const first = steps[0]

    if (message.outcome === "succeeded" && first) {
      const parts = steps.flatMap((step) => step.content)
      const answerWords = parts.reduce((total, part) => total + (part.type === "text" ? words(part.text) : 0), 0)

      if (answerWords > 0) {
        const result = coachTurn({
          assistant,
          promptText: prompt.text,
          promptFileCount: prompt.files?.length ?? 0,
          answerWords,
          tools: parts.flatMap((part) =>
            part.type === "tool" ? [{ tool: part.name, status: part.state.status }] : [],
          ),
          modelTier: tiers[`${first.model.providerID}/${first.model.id}`],
        })

        if (result.length) notes.set(prompt.id, result)
      }
    }

    prompt = undefined
  }

  return notes
}
