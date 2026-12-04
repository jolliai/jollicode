# Desktop Icons

`jolli.svg` contains the official Jolli symbol, extracted from
`jolliedu/frontend/public/assets/jolli-transparent-black.svg`, with transparent square padding.
The desktop channels share this symbol. `icon.png` and the numbered PNGs supply Linux window and
launcher icons (including WSL); `icon.ico` supplies Windows. macOS uses `icon.icns` and `dock.png`,
plus `prod/icon.icon/Assets/icon.png` for Icon Composer on macOS 26 and later.

Render the SVG at 1024×1024, then derive the smaller PNGs and ICNS representations using
premultiplied-alpha downsampling. Keep `dock.png` identical to the 256×256 ICNS representation.

Use electron-builder's icon converter to produce the ICNS container. Its representations span
16–1024px; replace each PNG payload with the matching downsample of the same master image so
edges remain consistent on light and dark backgrounds. `dock.png` matches `ic13` (128px at 2×).

`script/copy-icons.ts` copies the selected channel into `resources/icons` before development
startup and packaging. Update the channel assets rather than only the copied resources.
