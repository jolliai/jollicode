export * as QuestionTool from "./question.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { TypedText } from "@opencode/jolli/typed-text"
import { SessionFeedback } from "../../session/feedback.js"
import { ToolFailure } from "@opencode/ai/effect"
import { Effect, Schema } from "effect"
import { Form } from "../../form.js"
import { Permission } from "../../permission.js"
import { Question } from "@opencode/schema/question"

export const name = "question"

export const description = `Use this tool when you need to ask the user questions during execution. This allows you to:
1. Gather user preferences or requirements
2. Clarify ambiguous instructions
3. Get decisions on implementation choices as you work
4. Offer choices to the user about what direction to take.

Usage notes:
- A "Type your own answer" option is added automatically; don't include a separate option for free form answers
- Set \`multiple: true\` to allow selecting more than one option
- If you recommend a specific option, make that the first option in the list and add "(Recommended)" at the end of the label`

export const Input = Schema.Struct({
  questions: Schema.Array(Question.Prompt).check(Schema.isNonEmpty()).annotate({ description: "Questions to ask" }),
})

export const Output = Schema.Struct({
  answers: Schema.Array(Question.Answer),
})
export type Output = typeof Output.Type

export class CancelledError extends Schema.TaggedError<CancelledError>()("QuestionTool.CancelledError", {}) {
  override get message() {
    return "The user dismissed this question"
  }
}

function renderAnswers(
  questions: ReadonlyArray<Question.Prompt>,
  answers: ReadonlyArray<Question.Answer>,
  signed: boolean,
) {
  const formatted = questions.map((question, index) => {
    const values = answers[index]
    const text = values?.length
      ? values.map((value) =>
          signed && !question.options.some((option) => option.label === value) ? TypedText.typed(value) : value,
        )
      : ["Unanswered"]
    // Keep empty answer slots in the same positions as Array.join in the existing result.
    return TypedText.join([
      `"${question.question}"="`,
      ...text.flatMap((value, at) => (at === 0 ? [value] : [", ", value])),
      '"',
    ])
  })
  return TypedText.join([
    "User has answered your questions: ",
    TypedText.join(formatted, ", "),
    ". You can now continue with the user's answers in mind.",
  ])
}

export const toModelContent = (questions: ReadonlyArray<Question.Prompt>, answers: ReadonlyArray<Question.Answer>) =>
  renderAnswers(questions, answers, false).text

export const Plugin = {
  id: "opencode.tool.question",
  effect: Effect.fn("QuestionTool.Plugin")(function* (ctx: Context) {
    const forms = yield* Form.Service
    const permission = yield* Permission.Service

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false },
          description,
          input: Input,
          output: Output,
          execute: (input, context) =>
            permission
              .assert({
                action: "question",
                resources: ["*"],
                ...Permission.invocation(context),
              })
              .pipe(
                Effect.mapError((error) => new ToolFailure({ message: "Permission denied: question", error })),
                Effect.andThen(
                  forms
                    .ask({
                      sessionID: context.sessionID,
                      title: "Questions",
                      metadata: {
                        kind: "question",
                        tool: { messageID: context.messageID, id: context.id },
                      },
                      fields: [
                        toField(input.questions[0], 0),
                        ...input.questions.slice(1).map((question, index) => toField(question, index + 1)),
                      ],
                    })
                    .pipe(Effect.orDie),
                ),
                Effect.flatMap(
                  Effect.fnUntraced(function* (state) {
                    // Deliberate defect tunnel (see Permission.assert): a dismissal must dodge
                    // leaf `mapError` blankets so it never becomes model-facing tool output; it
                    // resurfaces as a typed failure at SessionModelRequest.executeTool.
                    // A dismissal with a message (e.g. from a non-interactive client) is ordinary
                    // model-facing feedback: the model continues instead of the step ending.
                    if (state.status === "cancelled" && state.message !== undefined)
                      return yield* new ToolFailure({ message: state.message })
                    if (state.status === "cancelled") return yield* Effect.die(new CancelledError())
                    const output = {
                      answers: input.questions.map((_, index): Question.Answer => {
                        const value = state.answer[`q${index}`]
                        if (value === undefined) return []
                        if (Array.isArray(value)) return Array.from(value)
                        return [String(value)]
                      }),
                    }
                    const rendered = renderAnswers(
                      input.questions,
                      output.answers,
                      SessionFeedback.isInteractive(state),
                    )
                    if (rendered.ranges.length)
                      SessionFeedback.capture({
                        sessionID: context.sessionID,
                        callID: context.id,
                        reply: state,
                        value: rendered,
                      })
                    return { output, content: rendered.text, metadata: { answers: output.answers } }
                  }),
                ),
              ),
        }),
      )
      .pipe(Effect.orDie)
  }),
}

function toField(question: Question.Prompt, index: number): Form.Field {
  return {
    key: `q${index}`,
    title: question.header,
    description: question.question,
    type: question.multiple === true ? "multiselect" : "string",
    options: question.options.map((option) => ({
      value: option.label,
      label: option.label,
      description: option.description,
    })),
    custom: true,
  }
}
