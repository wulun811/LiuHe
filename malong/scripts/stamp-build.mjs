#!/usr/bin/env node
// stamp-build.mjs — 构建时写入 build-info.json（A01/Q2）
//
// 用法：
//   node scripts/stamp-build.mjs          # 生成/更新 build-info.json
//   node scripts/stamp-build.mjs --check  # 只校验当前产物与 build-info.json 是否一致
//
// 约束：
//  · commit / dirty 在构建时取一次，运行时不动态执行 git、不读当前 .git/HEAD。
//  · artifact_hash 覆盖实际会加载的运行时代码（root、tools/、workflow/、dsh bridge 等），
//    不含 tests/docs/scripts/node_modules/data/.malong 等非运行物。
//  · build-info.json 本身不参与哈希（否则自指）。
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const OUT = join(ROOT, 'build-info.json')
const CHECK = process.argv.includes('--check')

const EXCLUDE_DIRS = new Set([
  '.git', 'node_modules', 'data', '.malong', '.ai-transactions',
  'tests', 'docs', 'benchmarks', 'scripts', 'review',
  'coverage', 'dist', 'build',
])
const EXCLUDE_PREFIXES = [
  ['dsh', 'bundle', 'server'],
  ['dsh', 'bundle', 'node_modules'],
]
const EXT = new Set(['.js', '.mjs', '.cjs', '.json', '.sh'])

function isExcluded(rel) {
  const parts = rel.split(sep)
  if (parts.some(p => EXCLUDE_DIRS.has(p))) return true
  for (const prefix of EXCLUDE_PREFIXES) {
    if (prefix.every((p, i) => parts[i] === p)) return true
  }
  if (rel === 'build-info.json') return true
  if (rel.endsWith('.tgz')) return true
  return false
}

function walk(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    const rel = relative(ROOT, p)
    if (isExcluded(rel)) continue
    if (e.isDirectory()) walk(p, out)
    else if (e.isFile() && EXT.has(e.name.slice(e.name.lastIndexOf('.')))) out.push(rel)
  }
  return out
}

function git(args, fallback = null) {
  try {
    return execFileSync('git', args, { cwd: ROOT, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return fallback
  }
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf-8'))
const commit = git(['rev-parse', 'HEAD'], 'unknown')
const status = git(['status', '--porcelain'], '')
const dirty = status ? true : false
const files = walk(ROOT).sort()
const lines = files.map(rel => `${sha256(readFileSync(join(ROOT, rel)))}  ${rel.split(sep).join('/')}`)
const artifactHash = sha256(lines.join('\n'))
const short = artifactHash.slice(0, 16)

// Q2：Bridge / server / parser 分别记录身份，不能只给一个总哈希。
// parser 是外部二进制：找不到时明确 unknown，不猜；找到时记录 sha256/size/version。
function fileSha256(p) {
  try { return sha256(readFileSync(p)) } catch { return 'unknown' }
}
function fileSize(p) {
  try { return statSync(p).size } catch { return null }
}
let parserPath = null
try {
  const { resolveParseBin } = await import(pathToFileURL(join(ROOT, 'parse-bin.js')).href)
  parserPath = resolveParseBin()
} catch {}
let parserVersion = 'unknown'
if (parserPath) {
  try {
    const out = execFileSync(parserPath, ['--version'], { encoding: 'utf-8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    // 解析器可能把启动日志写到 stdout；只接受明确的 semver，绝不把日志/路径当版本。
    const m = out.match(/\b\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?\b/)
    if (m) parserVersion = m[0]
  } catch {}
}
const bridgePath = join(ROOT, 'dsh', 'dsh-bridge.mjs')
const components = {
  server: { version: pkg.version, artifact_hash: artifactHash, build_id: `malong-${pkg.version}-${short}`, file_count: files.length },
  bridge: { version: pkg.version, file: 'dsh/dsh-bridge.mjs', sha256: existsSync(bridgePath) ? fileSha256(bridgePath) : 'unknown', size: existsSync(bridgePath) ? fileSize(bridgePath) : null },
  parser: { version: parserVersion, binary: parserPath ? basename(parserPath) : 'unknown', path: parserPath || null, sha256: parserPath ? fileSha256(parserPath) : 'unknown', size: parserPath ? fileSize(parserPath) : null },
}
const next = {
  schema: 2,
  product: 'malong',
  version: pkg.version,
  commit,
  dirty,
  artifact_hash: artifactHash,
  build_id: `malong-${pkg.version}-${short}`,
  built_at: new Date().toISOString(),
  source: 'source-tree',
  file_count: files.length,
  components,
}

if (CHECK) {
  let cur = null
  try { cur = JSON.parse(readFileSync(OUT, 'utf-8')) } catch {}
  const same = cur
    && cur.commit === next.commit
    && cur.dirty === next.dirty
    && cur.artifact_hash === next.artifact_hash
    && cur.version === next.version
    && cur.components?.bridge?.sha256 === next.components.bridge.sha256
    && cur.components?.parser?.sha256 === next.components.parser.sha256
    && cur.components?.parser?.path === next.components.parser.path
  if (!same) {
    console.error('[stamp-build] CHECK FAILED: build-info.json is missing or does not match the current artifact')
    console.error(JSON.stringify({ expected: next, actual: cur }, null, 2))
    process.exit(1)
  }
  console.log(`[stamp-build] OK ${next.build_id} commit=${next.commit} dirty=${next.dirty} files=${next.file_count}`)
  process.exit(0)
}

writeFileSync(OUT, JSON.stringify(next, null, 2) + '\n')
console.log(`[stamp-build] wrote build-info.json ${next.build_id} commit=${next.commit} dirty=${next.dirty} files=${next.file_count}`)
