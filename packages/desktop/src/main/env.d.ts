interface ImportMetaEnv {
  readonly OPENCODE_CHANNEL: string
  readonly OPENCODE_VERSION?: string
  /** JOLLI: a build-time Jolli gateway pin; empty when the signed-in tenant decides. */
  readonly JOLLICODE_GATEWAY_URL?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
