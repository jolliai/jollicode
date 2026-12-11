/** Remembers only successful read acknowledgements; later attempts can retry a rejected or refused sequence. */
export function createGroupReadMarker(mark: (sequence: number) => Promise<boolean>, update: () => void) {
  let acknowledged = 0

  return async (sequence: number) => {
    if (sequence <= acknowledged) return

    if (!(await mark(sequence))) return

    acknowledged = Math.max(acknowledged, sequence)
    update()
  }
}
