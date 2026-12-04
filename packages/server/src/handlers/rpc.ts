import { Rpc } from "@opencode/core/rpc"
import { RpcError, RpcInternalError } from "@opencode/protocol/errors"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { InteractivePrompt } from "../interactive-prompt"

export const RpcHandler = HttpApiBuilder.group(Api, "server.rpc", (handlers) =>
  handlers.handle("rpc.call", ({ params, payload, request }) =>
    Effect.gen(function* () {
      const rpc = yield* Rpc.Service
      const proof = request.headers[InteractivePrompt.header]
      const target = new URL(request.url, "http://localhost")
      const interactive =
        proof !== undefined && (yield* InteractivePrompt.verifiedBody(request, target.pathname + target.search, proof))
      // A caller that claims to be interactive and cannot prove it is refused, as prompt and command are.
      if (proof !== undefined && !interactive)
        return yield* new RpcError({ type: "rpc.invalid_proof", message: "Could not verify interactive RPC call" })
      const output = yield* rpc
        .call(params.rpcID, params.method, payload.input)
        .pipe(Effect.provideService(Rpc.Interactive, interactive))
      return output === undefined ? {} : { output }
    }).pipe(
      Effect.mapError((error) =>
        error.type === "rpc.invalid_output" || error.type === "rpc.internal"
          ? new RpcInternalError({ type: error.type, message: error.message })
          : new RpcError({
              type: error.type,
              message: error.message,
              ...(error.data === undefined ? {} : { data: error.data }),
            }),
      ),
      // Defects outside handler execution are still logged, never echoed to the client.
      Effect.catchDefect((defect) =>
        Effect.logError("rpc call failed", { rpc: params.rpcID, method: params.method, defect }).pipe(
          Effect.andThen(Effect.fail(new RpcInternalError({ type: "rpc.internal", message: "RPC call failed" }))),
        ),
      ),
    ),
  ),
)
