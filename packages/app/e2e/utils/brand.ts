import { Brand } from "../../../util/src/brand"

// The shared shell regressions exercise all of its layouts. Keep the product identity for the rest of the app.
const fixtureBrand = { ...Brand, tabLayout: undefined, builtinSidebar: false }

export { fixtureBrand as Brand }
