import { resolve, relative, sep } from 'node:path'

export const ErrorCodes = {
  FILE_NOT_FOUND: 'FILE_NOT_FOUND',
  OLD_STRING_NOT_FOUND: 'OLD_STRING_NOT_FOUND',
  AMBIGUOUS_MATCH: 'AMBIGUOUS_MATCH',
  TXN_NOT_FOUND: 'TXN_NOT_FOUND',
  INVALID_INPUT: 'INVALID_INPUT',
  INVALID_ACTION: 'INVALID_ACTION',
  SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE',
  INDEX_STALE: 'INDEX_STALE',
  PATH_BLOCKED: 'PATH_BLOCKED',
  TIMEOUT: 'TIMEOUT',
  NO_MATCH: 'NO_MATCH',
  FILE_TOO_LARGE: 'FILE_TOO_LARGE',
  BACKUP_FAILED: 'BACKUP_FAILED',
  STALE_CONTENT: 'STALE_CONTENT',
  // G1-R1（2026-10-29 专家独立复核 LH-CE11/CE12）：本事务已写过的文件，写前发现磁盘不是
  // 「本事务上次写入的那一版」——第三方插入了写入。必须拒绝，不能默默基于外部内容提交。
  TRANSACTION_VERSION_CONFLICT: 'TRANSACTION_VERSION_CONFLICT',
  CHUNK_SEQ_GAP: 'CHUNK_SEQ_GAP',
  CHUNK_INCOMPLETE: 'CHUNK_INCOMPLETE',
  INTERNAL: 'INTERNAL',
}

// 第三参有两种合法写法：对象（任意附加字段）与字符串（一句 suggestion）。仓内 119 处调用传的是字符串——
// 旧实现直接 spread：建议整条丢失，还回给调用方「0..n 每个字符一个键」的垃圾（2026-12-01 自查实测）。
export function makeError(code, message, extra = {}) {
  const fields = typeof extra === 'string'
    ? (extra ? { suggestion: extra } : {})
    : (extra && typeof extra === 'object' && !Array.isArray(extra) ? extra : {})
  return { error_code: code, error: code.toLowerCase(), message, ...fields }
}

// 受保护段分两级（2026-12-13 用户反馈：保护不该等于硬拒绝）：
// · confirmable=true：依赖/生成物（node_modules/venv/__pycache__）与秘密配置（.env/*.pem/*.key）。
//   这类路径「手滑误改」要拦、但真要改要放行：写入口第一次命中返回 PATH_BLOCKED + confirm_required，
//   调用方显式带 allow_protected_path=true 重试同一次写即放行（沿用 allow_unsafe_no_base 的 boolean 确认口径）。
//   读入口不传该参数 → 读保护段仍硬拦（尤其秘密文件不进上下文）。
// · confirmable=false：.git 内部与工具自身状态（.malong/.ai-transactions）——经编辑工具写它们只会
//   损坏仓库/事务与索引自洽性，确认也不开：.git 走 git 命令，工具状态走工具自身动作。
const DENY_PATTERNS = [
  { pattern: /(^|[\/\\])\.git([\/\\]|$)/i, name: '.git', confirmable: false },
  // 0.7.3 复验 P1：env 模板（.env.example/.sample/.template/.dist）不是秘密——须排在 .env 通配之前：
  // 可读（read 入口带 forRead 时放行），写仍 confirmable。真实 .env/.env.local/.env.production 不受影响。
  { pattern: /(^|[\/\\])\.env(\.[\w-]+)*\.(example|sample|template|dist)([\/\\]|$)/i, name: '.env', confirmable: true, template: true }, // 0.7.4 复验 P3-3：允许中间段（.env.local.example / .env.prod.sample）
  { pattern: /(^|[\/\\])\.env(\.|$)/i, name: '.env', confirmable: true }, // P2-C3：大小写变体（.ENV / .Env）同样拦截
  { pattern: /\.pem$/i, name: '.pem', confirmable: true },
  { pattern: /\.key$/i, name: '.key', confirmable: true },
  { pattern: /(^|[\/\\])node_modules([\/\\]|$)/, name: 'node_modules', confirmable: true },
  { pattern: /(^|[\/\\])(\.?venv)([\/\\]|$)/i, name: 'venv', confirmable: true },
  { pattern: /(^|[\/\\])__pycache__([\/\\]|$)/i, name: '__pycache__', confirmable: true },
  { pattern: /(^|[\/\\])\.ai-transactions([\/\\]|$)/, name: '.ai-transactions', confirmable: false },
  { pattern: /(^|[\/\\])\.malong([\/\\]|$)/, name: '.malong', confirmable: false }, // R17-5：与 .ai-transactions 对称
]

// 受保护且不可读：confirmable 写可确认、但读入口硬拦（模板除外——模板可读）。
// NO_BASE 指引专用：这类文件走 code_read 拿不到 read_ref，指引必须直接给双 opt-out 而不是死路。
export function protectedUnreadableSegment(filePath) {
  const hit = findProtectedSegment(filePath)
  if (!hit || hit.template) return null
  return hit
}

// 纯谓词：命中的受保护段 {name, confirmable, template?}，无命中返回 null（绝对路径在工作区内的相对段同样适用）
export function findProtectedSegment(filePath) {
  for (const { pattern, name, confirmable, template } of DENY_PATTERNS) {
    if (pattern.test(String(filePath))) return { name, confirmable: confirmable === true, ...(template ? { template: true } : {}) }
  }
  return null
}

function protectedPathBlocked(hit, filePath, opts = {}) {
  const forRead = opts?.forRead === true
  // 0.7.3 复验 P1：读被拦时不能用写口吻（reading entrypoints 没有 allow_protected_path、也不该假装有）；
  // 模板文件则明说可读、写需确认，两条出口都点名。
  let detail
  if (!hit.confirmable) {
    detail = `file path contains protected segment "${hit.name}": ${filePath} — never writable through edit tools (VCS internals or malong's own transaction/index state), not even with allow_protected_path=true. Use git commands for .git, or malong's own actions for its state.`
  } else if (hit.template) {
    detail = `file path contains protected segment "${hit.name}": ${filePath} — env template (.env.example/.sample/.template/.dist), not a secret. Reading tools (code_read/code_query) may read it; writing it still requires intentional confirmation — retry the same write with allow_protected_path=true.`
  } else if (forRead) {
    detail = `file path contains protected segment "${hit.name}": ${filePath} — secret config under "${hit.name}" is not readable through reading tools (secrets must not enter context; reading entrypoints deliberately have no allow_protected_path option). Nothing was read.`
  } else {
    detail = `file path contains protected segment "${hit.name}": ${filePath} — protected path; nothing was written. Secret/dependency files under "${hit.name}" are not readable through reading tools, and editing them requires intentional confirmation: retry the same write with allow_protected_path=true.`
  }
  return { blocked: true, reason: 'protected_path', detail, segment: hit.name, confirmable: hit.confirmable, ...(hit.template ? { template: true } : {}), ...(forRead ? { for_read: true } : {}) }
}

// 写入口报错时把受保护段事实放进回执（集中一处，防各调用点白名单漂移）
export function protectedPathErrorExtra(pathCheck) {
  const extra = { reason: pathCheck?.reason }
  if (pathCheck?.reason === 'protected_path') {
    extra.protected_segment = pathCheck.segment || null
    extra.confirmable = pathCheck.confirmable === true
    if (pathCheck.template) extra.template = true
    if (pathCheck.for_read) {
      // 读口径：没有可重试的确认参数，别把模型引向不存在的出口（0.7.3 复验 P1）
      extra.suggestion = 'Secret config files are not readable through reading tools by design (no read option exists); reference .env.example templates or variable names instead of values.'
    } else if (pathCheck.confirmable) {
      extra.confirm_required = true
      extra.suggestion = pathCheck.template
        ? 'Env template: readable via code_read/code_query without confirmation; to write it, retry the same write with allow_protected_path=true.'
        : 'Protected path: retry the same write with allow_protected_path=true only if editing this protected location is intentional; otherwise edit the project source instead.'
    }
  }
  return extra
}

// 15-A（专家 621f6f8 Windows 验收 §4.1）：设备保留名与尾点/尾空格——段级拒绝。
// Windows 语义：CON/NUL/COM1… 任一段（含带扩展名如 CON.txt）都是设备名；段尾点/空格会被文件系统静默裁剪。
// 平台门：仅 win32 生效（Linux 的 aux.rs 类合法文件不受影响）；测试可用 MALONG_TEST_FORCE_WIN_PATH_CHECKS=1 强制。
const WINDOWS_RESERVED_BASENAMES = new Set([
  'con', 'prn', 'aux', 'nul',
  ...Array.from({ length: 9 }, (_, i) => `com${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`),
])

export function windowsPathChecksEnabled() {
  return process.platform === 'win32' || process.env.MALONG_TEST_FORCE_WIN_PATH_CHECKS === '1'
}

// 纯函数：返回 null，或 { segment, kind }；kind = reserved_name | trailing_dot_or_space
export function findWindowsUnsafeSegment(filePath) {
  for (const seg of String(filePath).split(/[\/\\]+/)) {
    if (!seg || seg === '.' || /^[a-zA-Z]:$/.test(seg)) continue
    if (/[. ]$/.test(seg)) return { segment: seg, kind: 'trailing_dot_or_space' }
    if (WINDOWS_RESERVED_BASENAMES.has(seg.split('.')[0].toLowerCase())) {
      return { segment: seg, kind: 'reserved_name' }
    }
  }
  return null
}

function windowsUnsafeBlocked(bad, filePath) {
  return {
    blocked: true,
    reason: 'windows_invalid_path',
    detail: `windows-unsafe path segment 「${bad.segment}」 (${bad.kind}): device reserved names and trailing dot/space are not portable: ${filePath}`,
  }
}

export function validateFilePath(filePath, workspaceDir, opts = {}) {
  const allowProtectedPath = opts?.allowProtectedPath === true || opts?.allow_protected_path === true
  // forRead：读入口显式标记（guardReadPath/read_symbol 透传）——env 模板可读；秘密段读仍拦（走读口径文案）
  const forRead = opts?.forRead === true
  if (!filePath || typeof filePath !== 'string') {
    return { blocked: true, reason: 'invalid_path', detail: 'file path is empty or not a string' }
  }
  const isAbsolute = filePath.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(filePath)

  if (isAbsolute) {
    // 绝对路径：仅当显式提供 workspaceDir 且路径 resolve 后落在 workspace 内才放行
    // （batch-edit 反向兼容契约）；否则拒绝——join(ws, abs) 会让绝对路径「胜出」→
    // 读写工作区外任意文件（递归进化第 5 轮 P0#1）
    if (workspaceDir) {
      const resolved = resolve(filePath)
      const wsResolved = resolve(workspaceDir)
      if (resolved === wsResolved || resolved.startsWith(wsResolved + sep)) {
        if (windowsPathChecksEnabled()) {
          const bad = findWindowsUnsafeSegment(relative(wsResolved, resolved))
          if (bad) return windowsUnsafeBlocked(bad, filePath)
        }
        // 受保护段对绝对路径同样适用（旧实现工作区内绝对路径直接 ok → 相对被拦、绝对绕过的不对称洞）
        const hitAbs = findProtectedSegment(relative(wsResolved, resolved))
        if (hitAbs) {
          if (hitAbs.template && forRead) return { ok: true, protected_segment: hitAbs.name, template: true }
          if (allowProtectedPath && hitAbs.confirmable) return { ok: true, protected_segment: hitAbs.name, protected_confirmed: true }
          return protectedPathBlocked(hitAbs, filePath, opts)
        }
        return { ok: true }
      }
      return { blocked: true, reason: 'path_traversal', detail: `absolute path outside workspace: ${filePath}` }
    }
    return { blocked: true, reason: 'absolute_path', detail: `absolute path is not allowed (must be workspace-relative): ${filePath}` }
  }

  // r9(P8)：段级匹配——旧实现 `includes('..')` 误杀 foo..bar.txt / v1.0..1.js 等合法文件名；
  // 只有独立的 `..` 路径段才构成穿越
  if (/(^|[\/\\])\.\.([\/\\]|$)/.test(filePath)) {
    return { blocked: true, reason: 'path_traversal', detail: `file path contains "..": ${filePath}` }
  }

  const hit = findProtectedSegment(filePath)
  if (hit) {
    if (hit.template && forRead) return { ok: true, protected_segment: hit.name, template: true }
    if (allowProtectedPath && hit.confirmable) return { ok: true, protected_segment: hit.name, protected_confirmed: true }
    return protectedPathBlocked(hit, filePath, opts)
  }
  if (windowsPathChecksEnabled()) {
    const bad = findWindowsUnsafeSegment(filePath)
    if (bad) return windowsUnsafeBlocked(bad, filePath)
  }
  return { ok: true }
}

export function findClosestMatch(content, oldStr) {
  if (!oldStr || !content) return null

  const normContent = content.replace(/\s+/g, ' ').trim()
  const normOld = oldStr.replace(/\s+/g, ' ').trim()
  if (normContent.includes(normOld)) {
    const result = {
      found_via: 'whitespace_normalized',
      similarity: 1.0,
      suggestion: 'old_string matches after whitespace normalization - check indentation/spacing',
    }
    const lines = content.split('\n')
    const oldLines = oldStr.split('\n')
    const wsDiff = _detectWhitespaceDiff(content, oldStr, _findBestLine(lines, oldLines))
    if (wsDiff) result.whitespace_diff = wsDiff
    return result
  }

  const lines = content.split('\n')
  const oldLines = oldStr.split('\n')
  const windowSize = Math.max(1, oldLines.length)
  let bestLine = -1
  let bestScore = 0
  let bestSnippet = ''

  for (let i = 0; i <= lines.length - windowSize; i++) {
    const window = lines.slice(i, i + windowSize).join('\n')
    const score = _jaccardSimilarity(window, oldStr)
    if (score > bestScore) {
      bestScore = score
      bestLine = i + 1
      const snippetLines = lines.slice(i, i + Math.min(windowSize + 1, 4))
      bestSnippet = snippetLines.join('\n')
      if (bestSnippet.length > 200) bestSnippet = bestSnippet.slice(0, 200) + '...'
    }
  }

  if (bestScore >= 0.3) {
    const result = {
      line: bestLine,
      similarity: Math.round(bestScore * 100) / 100,
      snippet: bestSnippet,
    }
    const wsDiff = _detectWhitespaceDiff(content, oldStr, bestLine)
    if (wsDiff) result.whitespace_diff = wsDiff
    return result
  }

  return null
}

function _findBestLine(lines, oldLines) {
  if (!oldLines.length) return 1
  const firstOld = oldLines[0].trim()
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === firstOld) return i + 1
  }
  let bestLine = 1, bestScore = 0
  for (let i = 0; i < lines.length; i++) {
    const score = _jaccardSimilarity(lines[i], oldLines[0])
    if (score > bestScore) { bestScore = score; bestLine = i + 1 }
  }
  return bestLine
}

function _jaccardSimilarity(a, b) {
  const tokensA = new Set(a.toLowerCase().split(/\s+/).filter(Boolean))
  const tokensB = new Set(b.toLowerCase().split(/\s+/).filter(Boolean))
  let intersection = 0
  for (const t of tokensA) {
    if (tokensB.has(t)) intersection++
  }
  const union = new Set([...tokensA, ...tokensB]).size
  return union > 0 ? intersection / union : 0
}

function _detectWhitespaceDiff(content, oldStr, bestLine) {
  const lines = content.split('\n')
  const oldLines = oldStr.split('\n')
  if (oldLines.length === 0) return null

  for (let j = 0; j < oldLines.length; j++) {
    const fileLine = lines[bestLine - 1 + j] || ''
    const oldLine = oldLines[j]
    if (fileLine.trim() !== oldLine.trim()) continue

    const fileIndent = fileLine.match(/^[\t ]*/)?.[0] || ''
    const oldIndent = oldLine.match(/^[\t ]*/)?.[0] || ''

    if (fileIndent !== oldIndent) {
      const fileSpaces = fileIndent.replace(/\t/g, '  ').length
      const oldSpaces = oldIndent.replace(/\t/g, '  ').length
      return {
        type: 'indentation_mismatch',
        line: bestLine + j,
        file_indent: fileSpaces,
        your_indent: oldSpaces,
        detail: `file uses ${fileSpaces} spaces at line ${bestLine + j}, your old_string uses ${oldSpaces} spaces`,
      }
    }

    const fileTrailing = fileLine.endsWith(' ') || fileLine.endsWith('\t')
    const oldTrailing = oldLine.endsWith(' ') || oldLine.endsWith('\t')
    if (fileTrailing !== oldTrailing) {
      return {
        type: 'trailing_whitespace',
        line: bestLine + j,
        detail: fileTrailing
          ? `file has trailing whitespace at line ${bestLine + j}, your old_string does not`
          : `your old_string has trailing whitespace at line ${bestLine + j}, file does not`,
      }
    }
  }

  return null
}
