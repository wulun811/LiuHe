import { extname, sep, resolve, join } from 'node:path'
import { existsSync, readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { tmpdir } from 'node:os'
import { validateSyntax } from '../../write-runtime.js'

function detectIndentStyle(content) {
  const lines = content.split('\n')
  let spaces2 = 0, spaces4 = 0, tabs = 0
  for (const line of lines) {
    const m = /^(\s+)/.exec(line)
    if (!m) continue
    const ws = m[1]
    if (ws.includes('\t')) tabs++
    else if (ws.length % 4 === 0) spaces4++
    else if (ws.length % 2 === 0) spaces2++
  }
  if (tabs > spaces4 && tabs > spaces2) return { style: 'tab', size: 1 }
  if (spaces4 >= spaces2) return { style: 'space', size: 4 }
  return { style: 'space', size: 2 }
}

function checkIndentation(newContent, indentStyle) {
  const errors = []
  const lines = newContent.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line.trim()) continue
    const m = /^(\s+)/.exec(line)
    if (!m) continue
    const ws = m[1]

    if (indentStyle.style === 'tab') {
      if (ws.includes(' ') && !ws.includes('\t')) {
        errors.push({ line: i + 1, message: `expected tab indent, found ${ws.length} spaces`, severity: 'warning' })
      }
    } else {
      if (ws.includes('\t')) {
        errors.push({ line: i + 1, message: `expected ${indentStyle.size}-space indent, found tab`, severity: 'warning' })
      } else if (ws.length % indentStyle.size !== 0) {
        errors.push({ line: i + 1, message: `expected ${indentStyle.size}-space indent, found ${ws.length} spaces`, severity: 'warning', suggestion: `change to ${Math.round(ws.length / indentStyle.size) * indentStyle.size} spaces` })
      }
    }
  }
  return errors
}

function checkSyntaxBasic(newContent, ext) {
  const errors = []
  const lines = newContent.split('\n')

  const openers = { '(': ')', '[': ']', '{': '}' }
  const closers = new Set([')', ']', '}'])
  const stack = []
  let inMultiLineString = false
  let multiLineStringChar = ''
  let inBlockComment = false

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    let inString = inMultiLineString
    let stringChar = multiLineStringChar
    let blockComment = inBlockComment

    for (let j = 0; j < line.length; j++) {
      const ch = line[j]
      // r58: 块注释（含 JSDoc）跳过——旧实现只跳 // 与 #，注释内括号全进 stack，加一行注释误报括号失衡
      if (blockComment) {
        if (line.slice(j, j + 2) === '*/') {
          blockComment = false
          j++
        }
        continue
      }
      if (inString) {
        if (stringChar.length === 3) {
          if (line.slice(j, j + 3) === stringChar) {
            inString = false
            multiLineStringChar = ''
            j += 2
          }
          continue
        }
        if (ch === stringChar && line[j - 1] !== '\\') {
          inString = false
          multiLineStringChar = ''
        }
        continue
      }
      if (ext === '.py') {
        const tri = line.slice(j, j + 3)
        if (tri === '"""' || tri === "'''") {
          inString = true
          stringChar = tri
          multiLineStringChar = tri
          j += 2
          continue
        }
      }
      if (ch === '"' || ch === "'" || ch === '`') { inString = true; stringChar = ch; continue }
      if (ch === '#' && ext === '.py') break
      if (ch === '/' && line[j + 1] === '/') break
      // r58: 块注释起点（JSDoc 双星号同样命中）
      if (ch === '/' && line[j + 1] === '*') { blockComment = true; j++; continue }

      if (openers[ch]) {
        stack.push({ char: ch, line: i + 1, col: j + 1 })
      } else if (closers.has(ch)) {
        const top = stack.pop()
        if (!top) {
          errors.push({ line: i + 1, col: j + 1, message: `unexpected '${ch}'`, severity: 'error' })
        } else if (openers[top.char] !== ch) {
          errors.push({ line: i + 1, col: j + 1, message: `mismatched '${ch}', expected '${openers[top.char]}' (opened at line ${top.line})`, severity: 'error' })
        }
      }
    }
    inMultiLineString = inString && (stringChar.length === 3 || stringChar === '`')
    multiLineStringChar = inMultiLineString ? stringChar : ''
    inBlockComment = blockComment
  }

  for (const unclosed of stack) {
    errors.push({ line: unclosed.line, col: unclosed.col, message: `unclosed '${unclosed.char}'`, severity: 'error' })
  }

  return errors
}

function checkSymbolRefs(newContent, ext, codeIndexService) {
  if (!codeIndexService) return []
  const errors = []

  const defined = new Set()
  const used = new Set()
  const lines = newContent.split('\n')

  for (const line of lines) {
    let m
    if (ext === '.py') {
      m = /(?:def|class)\s+(\w+)/.exec(line)
      if (m) defined.add(m[1])
      m = /(?:import|from)\s+.*?(?:import\s+)?(\w+)/.exec(line)
      if (m) defined.add(m[1])
    } else {
      m = /(?:function|class|const|let|var)\s+(\w+)/.exec(line)
      if (m) defined.add(m[1])
      m = /import\s+(?:{([^}]+)}|(\w+))/.exec(line)
      if (m) {
        if (m[1]) m[1].split(',').forEach(s => defined.add(s.trim().split(/\s+as\s+/).pop().trim()))
        if (m[2]) defined.add(m[2])
      }
    }

    // P2-C4：\b[A-Z]\w+\b 不剥字符串/注释 → 字符串/注释里的 HttpRequest 假报 possibly undefined
    const code = line
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/\/\/.*$|#.*$/g, ' ')
      .replace(/`(?:[^`\\]|\\.)*`/g, ' ')
      .replace(/"(?:[^"\\]|\\.)*"/g, ' ')
      .replace(/'(?:[^'\\]|\\.)*'/g, ' ')
    const ids = code.match(/\b[A-Z]\w+\b/g) || []
    for (const id of ids) used.add(id)
    // R22-⑪：小写标识符 undefined 检测（此前只查大写开头——`validateUser()` 未定义永远不报）
    // 仅 JS 系（Python 内建 print/len 噪音太大）；`(?:^|[^.\w])` 排除成员调用形态 obj.method()
    if (['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx'].includes(ext)) {
      const JS_KEYWORDS = new Set(['function', 'class', 'const', 'let', 'var', 'return', 'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'break', 'continue', 'new', 'delete', 'typeof', 'instanceof', 'in', 'of', 'try', 'catch', 'finally', 'throw', 'import', 'export', 'from', 'default', 'async', 'await', 'yield', 'extends', 'super', 'void', 'with', 'debugger', 'this', 'typeof'])
      const JS_GLOBALS = new Set(['console', 'window', 'document', 'process', 'require', 'module', 'exports', 'global', 'globalThis', 'JSON', 'Math', 'Date', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'fetch', 'structuredClone', 'queueMicrotask', 'eval', 'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'Symbol', 'BigInt', 'RegExp', 'Function', 'Buffer', 'undefined', 'null', 'true', 'false'])
      for (const m of code.matchAll(/(?:^|[^.\w])([a-z]\w*)\s*\(/g)) {
        const id = m[1]
        if (!JS_KEYWORDS.has(id) && !JS_GLOBALS.has(id)) used.add(id)
      }
    }
  }

  const BUILTINS = new Set(['String', 'Number', 'Boolean', 'Object', 'Array', 'Map', 'Set', 'Promise', 'Error', 'TypeError', 'ValueError', 'Exception', 'True', 'False', 'None', 'Dict', 'List', 'Optional', 'Tuple', 'Int', 'Float'])

  for (const sym of used) {
    if (defined.has(sym) || BUILTINS.has(sym)) continue
    errors.push({ symbol: sym, message: `possibly undefined: ${sym}`, severity: 'info' })
  }

  return errors.slice(0, 10)
}

// 复验 P1→P2：tree-sitter 容错恢复会把缺右操作数的表达式补成合法节点（实测 daemon has_errors:false），
// 只靠 daemon 对表达式级错误假阴性。JS 家族(.js/.mjs/.cjs)再加一层 node --check 严格语法检查
// （临时文件，含 import/export 时按 .mjs 判 ESM）。
function nodeCheckSyntax(source, ext) {
  return new Promise((res) => {
    let dir = null
    try {
      const isEsm = ext === '.mjs' || /^\s*(import|export)\b/m.test(source)
      dir = mkdtempSync(join(tmpdir(), 'malong-validate-'))
      const f = join(dir, isEsm ? 'check.mjs' : 'check.js')
      writeFileSync(f, source, 'utf-8')
      execFile(process.execPath, ['--check', f], { timeout: 15000 }, (err, stdout, stderr) => {
        try { rmSync(dir, { recursive: true, force: true }) } catch {}
        if (!err) return res({ status: 'pass', engine: 'node --check' })
        const text = String(stderr || stdout || '')
        const msg = text.split('\n').find(l => /SyntaxError/.test(l)) || String(err.message || 'syntax error')
        res({ status: 'fail', engine: 'node --check', errors: [{ message: msg.trim(), severity: 'error' }] })
      })
    } catch (e) {
      try { if (dir) rmSync(dir, { recursive: true, force: true }) } catch {}
      res({ status: 'skip', reason: 'node --check unavailable: ' + (e?.message || String(e)) })
    }
  })
}

export async function handle(args, context) {
  const { codeIndexService, langParserService } = context
  const workspaceDir = args?.workspace_dir

  if (!workspaceDir) {
    return { error: 'missing_parameter', message: 'workspace_dir is required' }
  }

  const file = args?.file
  const newContent = args?.new_content
  if (!file || !newContent) {
    return { error: 'missing_parameter', message: 'file and new_content are required' }
  }
  // r54(P2): 非字符串 file/new_content 会让 extname/split 抛 TypeError（r23-fix3 同教训）
  if (typeof file !== 'string' || typeof newContent !== 'string') {
    return { error: 'invalid_input', message: 'file and new_content must be strings' }
  }

  const ext = extname(file)
  // r54(P2): resolve 归一化——workspaceDir 带尾斜杠时 `ws + sep` = `/ws//` 恒不匹配，合法文件被误判逃逸
  const wsNorm = resolve(workspaceDir)
  const absPath = resolve(wsNorm, file)
  if (!absPath.startsWith(wsNorm + sep)) {
    return { error: 'invalid_input', message: `File escapes workspace: ${file}` }
  }

  let originalContent = ''
  if (existsSync(absPath)) {
    try { originalContent = readFileSync(absPath, 'utf-8') } catch {}
  }

  const checks = {}

  // DSH 体检 P1：旧 'syntax' 只是括号配平（checkSyntaxBasic），语法非法但括号平衡时假阴性
  // （valid:true）。现在与写路径同源：syntax = 真 parser（validateSyntax，parser 不可用时
  // skip 并写明原因，不冒充 pass）；配平单列 bracket_balance。
  const bracketErrors = checkSyntaxBasic(newContent, ext)
  checks.bracket_balance = {
    status: bracketErrors.length === 0 ? 'pass' : 'fail',
    errors: bracketErrors.length > 0 ? bracketErrors : undefined,
  }
  const syn = await validateSyntax(langParserService || null, newContent, ext, file)
  checks.syntax = syn.status === 'pass' ? { status: 'pass' }
    : syn.status === 'fail' ? { status: 'fail', errors: (syn.errors || ['syntax errors detected by parser']).map(m => ({ message: String(m), severity: 'error' })) }
    : { status: 'skip', reason: syn.reason || 'langParser unavailable' }
  // 复验 P1→P2：daemon 通过 ≠ 语法合法（容错恢复实测放过缺右操作数的表达式）。
  // JS 家族再过一层 node --check；JSX 形态跳过该层（node --check 不认 JSX，只剩 daemon）。
  let strictEngine = null
  if (checks.syntax.status === 'pass' && ['.js', '.mjs', '.cjs'].includes(ext)) {
    const looksJsx = /<\/[A-Za-z][\w.]*>/.test(newContent) || /<[A-Z][A-Za-z0-9_.]*[\s/>]/.test(newContent)
    if (!looksJsx) {
      const strict = await nodeCheckSyntax(newContent, ext)
      if (strict.status === 'fail') checks.syntax = { status: 'fail', engine: strict.engine, errors: strict.errors }
      else if (strict.status === 'pass') strictEngine = strict.engine
      else checks.syntax = { ...checks.syntax, strict_skip_reason: strict.reason }
    }
  }

  if (originalContent) {
    const indentStyle = detectIndentStyle(originalContent)
    const indentErrors = checkIndentation(newContent, indentStyle)
    checks.indentation = {
      status: indentErrors.length === 0 ? 'pass' : indentErrors.some(e => e.severity === 'error') ? 'fail' : 'warn',
      detected_style: `${indentStyle.style === 'tab' ? 'tab' : indentStyle.size + '-space'}`,
      errors: indentErrors.length > 0 ? indentErrors.slice(0, 10) : undefined,
    }
  } else {
    checks.indentation = { status: 'skip', reason: 'original file not found' }
  }

  const symbolErrors = checkSymbolRefs(newContent, ext, codeIndexService)
  checks.symbol_references = {
    status: symbolErrors.length === 0 ? 'pass' : 'warn',
    errors: symbolErrors.length > 0 ? symbolErrors : undefined,
  }

  const errorCount = [checks.syntax, checks.bracket_balance, checks.indentation, checks.symbol_references]
    .reduce((n, c) => n + (c.errors?.filter(e => e.severity === 'error').length || 0), 0)
  const warnCount = [checks.syntax, checks.bracket_balance, checks.indentation, checks.symbol_references]
    .reduce((n, c) => n + (c.errors?.filter(e => e.severity !== 'error').length || 0), 0)

  let nextStep = null
  if (errorCount === 0 && checks.syntax.status === 'pass') {
    nextStep = strictEngine
      ? 'Validation passed (' + strictEngine + ' syntax + bracket balance). Apply with edit_transaction.'
      : 'Validation passed (tree-sitter parse + bracket balance; tree-sitter is error-recovering — expression-level gaps may pass, runtime checks remain the authority). Apply with edit_transaction.'
  } else if (errorCount === 0) {
    nextStep = 'Bracket/indentation checks passed; syntax NOT verified (parser unavailable: ' + (checks.syntax.reason || 'skip') + '). Do not treat this as a syntax pass — apply via edit_transaction (the write path re-validates with the parser) or start the parser and re-validate.'
  } else {
    nextStep = 'Fix the errors above, then re-validate.'
  }

  return {
    valid: errorCount === 0,
    checks,
    summary: { errors: errorCount, warnings: warnCount, fixable: errorCount > 0 },
    next_step: nextStep,
  }
}
