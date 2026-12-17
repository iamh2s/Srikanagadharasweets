// Builds the release tarball from a finished build (docs/HOSTINGER_VPS_PLAN.md section 9.2 A). No dependencies.
//   node scripts/vps/make-release.mjs --shop <shop> --sha <40 hex> --out <file.tar.gz>
// Run it in CI after `npm run build` and `npm prune --omit=dev`. It copies a fixed include list into a staging folder,
// refuses symlinks and special files, writes manifest.json (every file's sha256 and size), tars it in a fixed, reproducible
// form, then lists the result with the same verifier the server uses.
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const INCLUDE = ['dist', 'server/dist', 'server/generated', 'server/prisma', 'package.json', 'prisma.config.ts', 'node_modules']

function arg(name) {
  const i = process.argv.indexOf(`--${name}`)
  return i > 0 ? process.argv[i + 1] : undefined
}
const shop = arg('shop')
const sha = arg('sha')
const out = arg('out')
if (!/^[a-z][a-z0-9]{1,23}$/.test(shop ?? '') || !/^[0-9a-f]{40}$/.test(sha ?? '') || !out) {
  console.error('usage: make-release.mjs --shop <shop> --sha <40 hex> --out <file.tar.gz>')
  process.exit(2)
}
const root = process.cwd()
const fail = (message) => { console.error(`make-release: ${message}`); process.exit(1) }

for (const needed of ['server/dist/server/index.js', 'dist/index.html', 'node_modules/prisma/build/index.js']) {
  if (!fs.existsSync(path.join(root, needed))) {
    fail(`${needed} is missing. ${needed.includes('prisma') ? 'The migrate step needs the Prisma CLI in node_modules: it must be a production dependency (build-day prerequisite B-9).' : 'Run the build first.'}`)
  }
}

// The migrate step runs the Prisma schema engine, which prisma and @prisma/engines fetch in their INSTALL scripts. Build with
// `npm ci` (scripts on) and never --ignore-scripts for them. The VPS is Ubuntu 24.04 (OpenSSL 3): fail if that binary is absent.
const ENGINE = 'node_modules/@prisma/engines/schema-engine-debian-openssl-3.0.x'
if (!fs.existsSync(path.join(root, ENGINE))) {
  fail(`${ENGINE} is missing. The Linux schema engine was not downloaded (was npm ci run with --ignore-scripts, or on a platform other than Linux x64?). The release would not be able to run migrations.`)
}

const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'sks-release-'))
const files = {}

function copy(rel) {
  const from = path.join(root, rel)
  const st = fs.lstatSync(from)
  if (st.isSymbolicLink()) fail(`symlink in the release: ${rel}`)
  if (st.isDirectory()) {
    fs.mkdirSync(path.join(stage, rel), { recursive: true })
    for (const name of fs.readdirSync(from).sort()) {
      // .bin holds symlinks to scripts; nothing at run time needs it, and the verifier refuses symlinks.
      if (name === '.bin' && path.basename(path.dirname(from)) === 'node_modules') continue
      if (name === '.bin' && rel === 'node_modules') continue
      copy(`${rel}/${name}`)
    }
  } else if (st.isFile()) {
    if (rel.split('/').includes('.env') || /(^|\/)\.env(\.|$)/.test(rel)) fail(`env file in the release: ${rel}`)
    if (/\.(pem|key)$/.test(rel) && !rel.startsWith('node_modules/')) fail(`key-like file in the release: ${rel}`)
    const data = fs.readFileSync(from)
    fs.writeFileSync(path.join(stage, rel), data)
    files[rel] = { sha256: createHash('sha256').update(data).digest('hex'), size: data.length }
  } else {
    fail(`not a file or directory: ${rel}`)
  }
}
for (const item of INCLUDE) copy(item)

// node_modules/.bin may be nested inside packages too; the verifier would refuse them, so fail early with the path.
fs.writeFileSync(path.join(stage, 'manifest.json'), `${JSON.stringify({ version: 1, sha, shop, files }, null, 1)}\n`)

const tar = spawnSync('tar', ['--force-local', '--format=gnu', '--sort=name', '--owner=0', '--group=0', '--numeric-owner', '--mode=u=rwX,go=rX',
  '-czf', path.resolve(out), '-C', stage, '.'], { stdio: 'inherit' })
if (tar.status !== 0) fail('tar failed')
fs.rmSync(stage, { recursive: true, force: true })

const verify = spawnSync(process.execPath, [new URL('./sks-verify-release.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'), 'list', path.resolve(out)], { stdio: 'inherit' })
if (verify.status !== 0) fail('the finished archive did not pass the verifier')
const CAP = 209715200 // the deploy path's upload cap (sks-deploy-entry); keep in step with SPOOL_CAP_BYTES
const bytes = fs.statSync(out).size
if (bytes > CAP) fail(`the archive is ${bytes} bytes, over the ${CAP} byte upload cap`)
console.log(`release ${shop} ${sha.slice(0, 12)}: ${Object.keys(files).length} files, ${fs.statSync(out).size} bytes`)
