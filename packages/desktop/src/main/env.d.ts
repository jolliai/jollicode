interface ImportMetaEnv {
  readonly OPENCODE_CHANNEL: string
  // Build-time gateway override; empty string means "use the Brand default". See electron.vite.config.ts.
  readonly JOLLICODE_GATEWAY_URL: string
  // Build-time CLI release pinned for the WSL installer; empty in local builds. See electron.vite.config.ts.
  readonly JOLLICODE_CLI_VERSION: string
  // Development only: the renderer's DevTools port, from a local `.env.local`; absent means 9222. See index.ts.
  readonly MAIN_VITE_REMOTE_DEBUGGING_PORT?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}

declare module "virtual:opencode-server" {
  export namespace Server {
    export const listen: typeof import("../../../opencode/dist/types/src/node").Server.listen
    export type Listener = import("../../../opencode/dist/types/src/node").Server.Listener
  }
  export namespace Config {
    export const get: typeof import("../../../opencode/dist/types/src/node").Config.get
    export type Info = import("../../../opencode/dist/types/src/node").Config.Info
  }
  export const pinGateway: typeof import("../../../opencode/dist/types/src/node").pinGateway
  export namespace JolliToolActivityExit {
    export const flush: typeof import("../../../opencode/dist/types/src/node").JolliToolActivityExit.flush
  }
  export const bootstrap: typeof import("../../../opencode/dist/types/src/node").bootstrap
}
