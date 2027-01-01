// 生成插件图标数据：icon.png 取自 FreeCode 安装目录 resources/freecode.ico 的 256×256 图层。
// 读取 icon.png，写回 lib/icon.mjs（PNG data URI，供 auth.icon 使用）以及 package.json 的 magpie.icon。
import { readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const png = readFileSync(join(root, "icon.png"))
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
if (png.length < 24 || !png.subarray(0, 8).equals(PNG_SIG)) {
  throw new Error("icon.png 不是有效的 PNG 文件")
}
const width = png.readUInt32BE(16)
const height = png.readUInt32BE(20)
const dataUri = `data:image/png;base64,${png.toString("base64")}`

writeFileSync(
  join(root, "lib", "icon.mjs"),
  [
    `// 由 scripts/make-icon.mjs 生成：插件图标（FreeCode 官方图标，${width}×${height} PNG data URI）`,
    `export const ICON = ${JSON.stringify(dataUri)}`,
    "",
  ].join("\n"),
)

const pkgPath = join(root, "package.json")
const pkg = JSON.parse(readFileSync(pkgPath, "utf8"))
pkg.magpie = pkg.magpie || {}
pkg.magpie.icon = dataUri
writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n")
console.log(`icon.png ${png.length} bytes (${width}×${height}), lib/icon.mjs + package.json updated`)
