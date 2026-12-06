// Env drift: names the server reads must be documented, and env.template may hold only names the server reads
// or the runbook lists as Hostinger-only. Static: reads source files with regexes, never loads env values.
import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'

const NAME = '[A-Z][A-Z0-9_]{1,60}'

// Keys of the zod schema object in server/config/environment.ts: "  NAME: z...".
export const schemaNames = source => new Set([...source.matchAll(new RegExp('^ {2}(' + NAME + '):\\s{0,4}z\\.', 'gm'))].map(m => m[1]))
// process.env.NAME, process.env['NAME'] and const { NAME, NAME: alias } = process.env, outside comments, and not as part
// of a path or longer identifier.
export const processEnvNames = source => {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1')
  const direct = [...code.matchAll(new RegExp('(?<![\\w./])process\\.env(?:\\.(' + NAME + ')|\\[[\'"](' + NAME + ')[\'"]\\])', 'g'))]
    .map(m => m[1] ?? m[2])
  const destructured = [...code.matchAll(/\b(?:const|let|var)\s{1,10}\{([^{}]{1,800})\}\s{0,10}=\s{0,10}process\.env\b(?!\s{0,10}\.)/g)]
    .flatMap(m => m[1].split(',').map(key => key.trim().match(new RegExp('^(' + NAME + ')(?![\\w])'))?.[1]).filter(Boolean))
  return new Set([...direct, ...destructured])
}
// import.meta.env.VITE_NAME in the storefront: hPanel injects these at build time from the same template.
export const storefrontNames = source => new Set([...source.matchAll(/(?<![\w./])import\.meta\.env\.(VITE_[A-Z0-9_]{1,60})\b/g)].map(m => m[1]))
// Backticked names in a doc, alone or as NAME=value.
export const documentedNames = markdown => new Set([...markdown.matchAll(new RegExp('`(' + NAME + ')(?:=[^`\\n]{0,200})?`', 'g'))].map(m => m[1]))
// NAME= at the start of a template line, commented out or not. Values never matter.
export const templateNames = template => new Set([...template.matchAll(new RegExp('^(?:# ?)?(' + NAME + ')=', 'gm'))].map(m => m[1]))
// The runbook's "Hostinger-only variables" table: the first backticked names of each row, up to the next heading.
export function hostingerOnlyNames(runbook) {
  const start = runbook.indexOf('### Hostinger-only variables')
  if (start < 0) return new Set()
  const section = runbook.slice(start).split(/\n#{2,3} /)[0]
  return new Set(section.split('\n').filter(line => line.startsWith('| `'))
    .flatMap(line => [...line.split('|')[1].matchAll(new RegExp('`(' + NAME + ')`', 'g'))].map(m => m[1])))
}

async function sources(dir, extension) {
  const files = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      // server/data holds build output, not source.
      if (!['dist', 'generated', 'node_modules'].includes(entry.name) && !/^server[\\/]data$/.test(path)) files.push(...await sources(path, extension))
    }
    else if (extension.test(entry.name) && !/\.test\.|\.d\.ts$/.test(entry.name)) files.push(path)
  }
  return files
}
async function serverReads() {
  const read = schemaNames(await readFile('server/config/environment.ts', 'utf8'))
  for (const file of await sources('server', /\.ts$/)) for (const name of processEnvNames(await readFile(file, 'utf8'))) read.add(name)
  return read
}

test('every env name the server reads is in docs/ENVIRONMENT_VARIABLES.md', async () => {
  const read = await serverReads()
  const documented = documentedNames(await readFile('docs/ENVIRONMENT_VARIABLES.md', 'utf8'))
  assert.ok(read.size > 10, 'found only ' + read.size + ' names; the patterns may have drifted')
  assert.deepEqual([...read].filter(name => !documented.has(name)).sort(), [])
})

test('every env.template name is read by the server or the storefront build, or listed as Hostinger-only', async () => {
  const read = await serverReads()
  for (const file of await sources('src', /\.(?:ts|tsx)$/)) for (const name of storefrontNames(await readFile(file, 'utf8'))) read.add(name)
  const hostingerOnly = hostingerOnlyNames(await readFile('docs/HOSTINGER_DEPLOYMENT.md', 'utf8'))
  const names = templateNames(await readFile('scripts/hostinger/env.template', 'utf8'))
  assert.ok(names.size > 5, 'found only ' + names.size + ' template names')
  assert.deepEqual([...names].filter(name => !read.has(name) && !hostingerOnly.has(name)).sort(), [])
})

test('the parsers take names only, never values, comments or look-alikes', () => {
  const server = [
    "const a = process.env.REAL_NAME ?? process.env['BRACKET_NAME']",
    '// process.env.COMMENTED_OUT',
    '/* process.env.BLOCK_COMMENT */',
    "const url = 'https://x.example/process.env.NOT_IN_URL'",
    'const lower = process.env.lowercase_name',
    'const dynamic = process.env[key]',
    // DK-12: destructured reads, as in server/referenceNotifications.ts.
    'const { GMAIL_SMTP_USER: user, TWILIO_AUTH_TOKEN,',
    '  lower_case, DEFAULTED = "x", ...rest } = process.env',
    'const { NOT_FROM_ENV } = config',
    '// const { COMMENTED_DESTRUCTURE } = process.env',
  ].join('\n')
  assert.deepEqual([...processEnvNames(server)].sort(), ['BRACKET_NAME', 'DEFAULTED', 'GMAIL_SMTP_USER', 'REAL_NAME', 'TWILIO_AUTH_TOKEN'])
  assert.deepEqual([...storefrontNames("import.meta.env.VITE_SITE_URL; import.meta.env.DEV; x.import.meta.env.VITE_NOPE; import.meta.env.SECRET_KEY")], ['VITE_SITE_URL'])
  assert.deepEqual([...schemaNames("export const s = z.object({\n  GOOD_NAME: z.string(),\n  notEnv: z.string(),\n    NESTED: z.string(),\n})")], ['GOOD_NAME'])
  const template = [
    'DATABASE_URL=mysql://user:PASSWORD=hunter2@db/x?TOKEN=abc',
    '# CHECKOUT_STAGING=1',
    '# A comment that says NOT_A_NAME= here',
    '  INDENTED_TOO_FAR=1',
    'lower_case=1',
  ].join('\n')
  assert.deepEqual([...templateNames(template)].sort(), ['CHECKOUT_STAGING', 'DATABASE_URL'])
  assert.deepEqual([...documentedNames('Set `NODE_ENV=production` and `REDIS_URL`; not ORIGIN_LOCK or `lower`.')].sort(), ['NODE_ENV', 'REDIS_URL'])
  const runbook = '### Hostinger-only variables\n\n| Name | Why |\n|---|---|\n| `STOREFRONT_DIST` | read by `PORT` docs |\n| plain | no |\n\n## Next\n| `AFTER` | x |'
  assert.deepEqual([...hostingerOnlyNames(runbook)], ['STOREFRONT_DIST'])
})
