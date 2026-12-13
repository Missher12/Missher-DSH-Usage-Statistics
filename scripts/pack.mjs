import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {existsSync, readFileSync, mkdirSync, writeFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {dirname, join} from 'node:path'
import {fileURLToPath} from 'node:url'
const root = dirname(dirname(fileURLToPath(import.meta.url)))
const bundleFiles = ['lib/index.js', 'lib/client.js', 'lib/typert.js', 'lib/usage-aggregate.wasm']
for (const path of bundleFiles) {
  assert(existsSync(join(root, path)), `Missing bundle file: ${path} (run the build first)`)
}
mkdirSync(join(root, 'dist'), {recursive: true})
const output = execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', 'dist'], {cwd: root, encoding: 'utf8'})
const [pack] = JSON.parse(output)
for (const path of bundleFiles) {
  assert(pack.files.some(file => file.path === path), `Bundle omitted ${path}`)
}
const file = join(root, 'dist', pack.filename)
const sha256 = createHash('sha256').update(readFileSync(file)).digest('hex')
writeFileSync(join(root, 'dist', 'SHA256SUMS'), `${sha256}  ${pack.filename}\n`)
console.log(JSON.stringify({file, sha256, files: pack.files.length, size: pack.size}, null, 2))
