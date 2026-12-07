// workerd cannot load native addons. Handle paths read /proc on Linux, so nothing reaches these there.
const unavailable = () => new Error("Native FFI is unavailable on workerd")

export const DataType = {}

export function open(): never {
  throw unavailable()
}

export function load(): never {
  throw unavailable()
}

export function close(): never {
  throw unavailable()
}
