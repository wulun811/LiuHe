import { join, extname, sep } from 'node:path'
import { readFileSync, readdirSync } from 'node:fs'
import { validateFilePath } from '../../error-codes.js'

const SKIP_DIRS = new Set(['node_modules', '.git', '__pycache__', '.venv', 'venv', 'dist', 'build'])

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function isTestFile(path) {
  // r56: Windows 分隔符——walk 递归时 fullPath 是反斜杠（join 生成），`/tests/` 匹配不上 → 测试文件全跳过 → 0 mocks
  const norm = path.replace(/\\/g, '/')
  return /(?:^|\/)(?:tests?|__tests__)\/|\.test\.|\.spec\.|_test\./.test(norm)
}

function walkTestFiles(baseDir, dir, files, limit) {
  // r44: 哨兵法——收集到 maxFiles+1 即停；只有真拿到第 (maxFiles+1) 个测试文件才算截断。
  //      恰好 maxFiles 个（哪怕其后还跟着非测试条目）不会误报 truncated。
  if (files.length >= limit) return
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    if (files.length >= limit) return
    if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue
    const fullPath = join(dir, entry.name)
    if (entry.isDirectory()) {
      walkTestFiles(baseDir, fullPath, files, limit)
    } else if (entry.isFile() && isTestFile(fullPath)) {
      files.push((fullPath.startsWith(baseDir + sep) ? fullPath.slice(baseDir.length + 1) : fullPath).replace(/\\/g, '/'))
    }
  }
}

function extractSignature(content, functionName, ext) {
  const lines = content.split('\n')
  const fnEsc = escapeRegex(functionName)
  for (let i = 0; i < lines.length; i++) {
    let startRe
    if (ext === '.py') {
      startRe = new RegExp(`^\\s*(?:async\\s+)?def\\s+${fnEsc}\\s*\\(`)
    } else {
      // 11#4：补方法简写分支（class/object method `async NAME(`）——旧正则只认
      // `function NAME` 与 `const NAME =`，类方法/对象方法恒报 symbol_not_found。
      // 第三分支锚定行首（^）且括号闭合后必须跟 { 或 =>（方法体）——
      // 审查修复（二轮）：旧实现只锚定行首，函数提升的调用点 `helper(1, 2)` 被误判为定义，
      // 签名比对拿调用点参数（字面量）当形参 → 误报/漏报 mismatch
      startRe = new RegExp(`(?:function\\s+${fnEsc}|(?:const|let|var)\\s+${fnEsc}\\s*=\\s*(?:async\\s+)?(?:function)?\\s*)\\(|^\\s*(?:async\\s+)?${fnEsc}\\s*\\([^)]*\\)\\s*(?:\\{|=>)`)
    }
    if (startRe.exec(lines[i])) {
      let sigLine = lines[i]
      let j = i
      let depth = 0
      for (let k = 0; k < sigLine.length; k++) {
        if (sigLine[k] === '(') depth++
        else if (sigLine[k] === ')') depth--
      }
      while (depth > 0 && j < lines.length - 1) {
        j++
        sigLine += ' ' + lines[j].trim()
        for (let k = 0; k < lines[j].length; k++) {
          if (lines[j][k] === '(') depth++
          else if (lines[j][k] === ')') depth--
        }
      }
      let pm
      if (ext === '.py') {
        pm = new RegExp(`def\\s+${fnEsc}\\s*\\(([^)]*)\\)(?:\\s*->\\s*(.+?))?\\s*:`).exec(sigLine)
      } else {
        pm = new RegExp(`\\(([^)]*)\\)`).exec(sigLine)
      }
      if (pm) {
        const params = pm[1]
          ? pm[1].split(',').map(p => {
              const trimmed = p.trim()
              const name = trimmed.split(/[:\s=]/)[0].trim()
              const hasDefault = trimmed.includes('=')
              return { name, has_default: hasDefault, raw: trimmed }
            }).filter(p => p.name && p.name !== 'self' && p.name !== 'cls')
          : []
        const returnType = ext === '.py' && pm[2] ? pm[2].trim() : null
        return { name: functionName, params, return_type: returnType, line: i + 1 }
      }
    }
  }
  return null
}

function findMockUsage(content, functionName, testFile) {
  const mocks = []
  const lines = content.split('\n')
  const fnEscaped = escapeRegex(functionName)
  const fnLower = functionName.toLowerCase()

  const reReturnValue = new RegExp(`(?:mock|patch|spy|stub).*${fnEscaped}.*\\.return_value\\s*=\\s*(.+)`, 'i')
  const rePatch = new RegExp(`@(?:patch|mock).*${fnEscaped}`, 'i')
  const reSpy = new RegExp(`(?:jest\\.(?:fn|spyOn)|sinon\\.(?:stub|spy)).*${fnEscaped}`, 'i')
  const reCall = new RegExp(`mock_${escapeRegex(fnLower)}\\s*\\(([^)]*)\\)`, 'i')

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]

    let m
    m = reReturnValue.exec(line)
    if (m) {
      mocks.push({ file: testFile, line: i + 1, mock_type: 'return_value', value: m[1].trim(), context: line.trim() })
      continue
    }

    m = rePatch.exec(line)
    if (m) {
      mocks.push({ file: testFile, line: i + 1, mock_type: 'patch', value: line.trim(), context: line.trim() })
      continue
    }

    m = reSpy.exec(line)
    if (m) {
      mocks.push({ file: testFile, line: i + 1, mock_type: 'spy', value: line.trim(), context: line.trim() })
      continue
    }

    m = reCall.exec(line)
    if (m) {
      const argCount = m[1].trim() ? m[1].split(',').length : 0
      mocks.push({ file: testFile, line: i + 1, mock_type: 'call', arguments: m[1].trim(), arg_count: argCount, context: line.trim() })
    }
  }
  return mocks
}

function detectMismatches(signature, mocks) {
  const mismatches = []

  for (const mock of mocks) {
    if (mock.mock_type === 'return_value' && signature.return_type) {
      const val = mock.value
      const rt = signature.return_type
      // 字符串返回类型（-> str / Optional[str] 等）下字符串 mock 合法；
      // 旧逻辑任何字符串字面量对非 None/void 类型都报 mismatch（递归进化第 5 轮 P1#16）
      const isStringReturn = /\bstr\b|String/.test(rt)
      if (!isStringReturn && rt !== 'None' && rt !== 'void' && (val.startsWith("'") || val.startsWith('"'))) {
        mismatches.push({
          test_file: mock.file, line: mock.line, mock_type: 'return_value',
          issue: 'return type mismatch',
          current: mock.value,
          expected: `${rt}(...)`,
          suggestion: `update return_value to ${rt} object`,
        })
      }
    }

    if (mock.mock_type === 'call') {
      const requiredParams = signature.params.filter(p => !p.has_default).length
      if (mock.arg_count < requiredParams) {
        const missing = signature.params.slice(mock.arg_count).map(p => p.name)
        mismatches.push({
          test_file: mock.file, line: mock.line, mock_type: 'call',
          issue: 'missing parameters',
          current: `${mock.arg_count} arguments`,
          expected: `${requiredParams} required arguments`,
          suggestion: `add ${missing.join(', ')}`,
        })
      }
    }
  }
  return mismatches
}

export async function handle(args, context) {
  const workspaceDir = args?.workspace_dir

  if (!workspaceDir) {
    return { error: 'missing_parameter', message: 'workspace_dir is required' }
  }
  if (typeof workspaceDir !== 'string') {
    return { error: 'invalid_input', message: `workspace_dir must be a string (got ${typeof workspaceDir})` }
  }

  const file = args?.file
  const functionName = args?.function
  if (!file || !functionName) {
    return { error: 'missing_parameter', message: 'file and function are required' }
  }
  if (typeof file !== 'string' || typeof functionName !== 'string') {
    return { error: 'invalid_input', message: 'file and function must be strings' }
  }

  // r54(P0-3): file 无路径守卫——`../` 可读 workspace 外文件泄露签名。加 validateFilePath。
  const v = validateFilePath(file, workspaceDir)
  if (v.blocked) {
    return { error: 'PATH_BLOCKED', message: `file blocked: ${v.detail}`, suggestion: 'Provide a file path inside workspace_dir (no "..", no absolute paths outside workspace)' }
  }

  const absPath = join(workspaceDir, file)
  let content
  try { content = readFileSync(absPath, 'utf-8') } catch {
    return { error: 'file_not_found', message: `Cannot read file: ${file}` }
  }
  const ext = extname(file)
  const signature = extractSignature(content, functionName, ext)

  if (!signature) {
    return { error: 'symbol_not_found', message: `Function/method "${functionName}" definition not found in ${file}`, suggestion: 'Searches function declarations, function expressions, and class/object method definitions. Check the name and that it is a definition (not just a call site).' }
  }

  const MAX_TEST_FILES = 100
  const found = []
  // r44: 哨兵法收集 MAX+1——仅当真拿到第 101 个测试文件才 truncated（恰好 100 个不再误报，含其后跟非测试条目的边角）
  walkTestFiles(workspaceDir, workspaceDir, found, MAX_TEST_FILES + 1)
  const truncated = found.length > MAX_TEST_FILES
  const testFiles = truncated ? found.slice(0, MAX_TEST_FILES) : found

  let allMocks = []
  for (const tf of testFiles) {
    try {
      const testContent = readFileSync(join(workspaceDir, tf), 'utf-8')
      allMocks.push(...findMockUsage(testContent, functionName, tf))
    } catch {}
  }

  const mismatches = detectMismatches(signature, allMocks)

  let nextStep = null
  if (mismatches.length > 0) {
    nextStep = `Fix mismatches above, then verify: test_bridge(action="run")`
  } else if (allMocks.length === 0) {
    // Tier3：0 检查 ≠ 同步——没找到 mock 就如实说没找到，别给「in sync」的结论
    nextStep = `No mocks found for ${functionName} (0 checked) — nothing was verified. Check the function name or test file locations.`
  } else {
    nextStep = `Mocks are in sync. Run tests: test_bridge(action="run")`
  }

  return {
    target: {
      file,
      function: functionName,
      signature: `(${signature.params.map(p => p.raw).join(', ')})${signature.return_type ? ' -> ' + signature.return_type : ''}`,
      line: signature.line,
    },
    mock_mismatches: mismatches,
    truncated: truncated || undefined,
    warnings: truncated ? [`Scanned ${testFiles.length} test files (limit reached). Increase limit for larger repositories.`] : [],
    summary: {
      total_mocks_checked: allMocks.length,
      mismatches_found: mismatches.length,
      fixable: mismatches.length > 0,
    },
    next_step: nextStep,
  }
}
