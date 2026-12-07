import { Ipc } from "@opencode/plugin/gui"

/** What the Jolli window side asks of the main process. */
export const JolliMain = Ipc.define({
  id: "jolli",
  methods: {
    /** Brings the calling window to the front, restored if minimized: the person comes back from the browser. */
    focusWindow: {},
  },
})
