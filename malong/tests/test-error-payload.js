// test-error-payload.js — makeError 第三参的两种写法（2026-12-01 自查）
//
// 仓内 119 处 makeError(code, message, '一句建议')。旧实现把字符串 spread 成「0..n 每个字符一个键」：
// 建议整条丢失，参数校验错误（最高频的错误路径）回给模型的是几十个垃圾键。
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const MALONG_DIR = join(__dirname, '..')
const imp = (p) => import(pathToFileURL(p).href)
const { makeError } = await imp(join(MALONG_DIR, 'error-codes.js'))

let pass = 0
let fail = 0
function assert(cond, msg, detail) {
  if (cond) { pass++; console.log('  ✓ ' + msg) }
  else { fail++; console.log('  ✗ ' + msg + (detail ? ' — ' + String(detail).slice(0, 300) : '')) }
}
const hasNumericKey = (o) => Object.keys(o).some((k) => /^\d+$/.test(k))

// ①. 字符串第三参 = suggestion（旧实现：每个字符一个数字键，建议丢失）
const s = makeError('missing_parameter', 'workspace_dir is required', 'Pass the absolute project root path.')
assert(s.suggestion === 'Pass the absolute project root path.', '① 字符串第三参 → suggestion', JSON.stringify(s))
assert(!hasNumericKey(s), '① 不再出现数字键（旧实现每个字符一键）', Object.keys(s).join(','))
assert(s.error_code === 'missing_parameter' && s.error === 'missing_parameter' && s.message === 'workspace_dir is required', '① 三个基本字段不变', JSON.stringify(s))
assert(Object.keys(s).length === 4, '① 回执只有四个键', Object.keys(s).join(','))

// ②. 对象第三参：原样展开（既有写法不受影响）
const o = makeError('x', 'm', { suggestion: 'a', extra: 1 })
assert(o.suggestion === 'a' && o.extra === 1 && Object.keys(o).length === 5, '② 对象第三参原样展开', JSON.stringify(o))

// ③. 缺省 / 空串 / 非对象：不得凭空造字段
const d = makeError('x', 'm')
assert(JSON.stringify(d) === JSON.stringify({ error_code: 'x', error: 'x', message: 'm' }), '③ 缺省第三参不变', JSON.stringify(d))
const e = makeError('x', 'm', '')
assert(e.suggestion === undefined && Object.keys(e).length === 3 && !hasNumericKey(e), '③ 空字符串不产生空建议', JSON.stringify(e))
const a = makeError('x', 'm', ['not', 'an', 'object'])
assert(Object.keys(a).length === 3 && !hasNumericKey(a), '③ 数组第三参不再展开成数字键', JSON.stringify(a))

// ④. 真实调用方：code_task 缺 workspace_dir 的回执（六合线最高频的参数错误）
{
  const { handle } = await imp(join(MALONG_DIR, 'tools', 'tool-code-task', 'handler.js'))
  const r = await handle({ goal: 'g' }, {})
  assert(!!r && r.suggestion === 'Pass the absolute project root path.' && !hasNumericKey(r), '④ code_task 缺 workspace_dir：建议回到回执里，没有数字键', JSON.stringify(r))
}

console.log('test-error-payload: ' + pass + ' passed, ' + fail + ' failed')
process.exit(fail ? 1 : 0)
