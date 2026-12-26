// @ts-check
import path from 'node:path'

/**
 * Parse an explicit artifact destination directory from a user prompt.
 * Host-owned so artifact publishing and steering share one rule without the
 * host service importing loop heuristics.
 * @param {unknown} [prompt]
 * @returns {{hasDirective: boolean, directory: string}}
 */
export function requestedArtifactOutputDirective(prompt = '') {
  const text = String(prompt || '')
  // A source file commonly appears shortly after words such as “生成” (for
  // example: “生成 Word，把 C:\\source.png 插入其中”). Treat a local
  // path as a destination only when the wording contains an explicit
  // destination connector; otherwise the configured default directory wins.
  const connector = '(?:写入|写到|写至|存到|存至|放到|放至|保存(?:到|至)|生成(?:到|至)|导出(?:到|至)|(?:write|save|export)\\s+(?:to|in))'
  const candidates = []
  /** @param {number} index @returns {boolean} */
  const isNegated = (index) => /(?:不要|别再?|不再|禁止|勿|无需|不用|不需要|do\s+not|don't|never)[^。！？!?，,；;\n]{0,16}$/i
    .test(text.slice(Math.max(0, index - 32), index))
  /** @param {number} index @param {unknown} rawValue */
  const addCandidate = (index, rawValue) => {
    if (isNegated(index)) {
      candidates.push({ index, directory: '' })
      return
    }
    let candidate = String(rawValue || '').trim()
      .replace(/[，。；;,.!?！？]+$/u, '')
      .replace(/\s+(?:(?:然后|并且|并|再|完成后)[\s\S]*|(?:and\s+then|then|afterwards)\b[\s\S]*)$/i, '')
      .replace(/\s+(?:这个|该)?(?:目录|文件夹|路径)$/u, '')
      .trim()
    if (!candidate) return
    if (/^[a-z]:$/i.test(candidate)) candidate += path.sep
    // User prompts can contain Windows paths even when the server/test runner
    // itself is hosted on Linux. node:path follows the host platform, so
    // path.isAbsolute('E:\\output') is false on POSIX and silently drops an
    // otherwise explicit destination. Select path semantics from the value
    // instead of from process.platform, while keeping POSIX paths unchanged.
    const pathApi = /^[a-z]:[\\/]/i.test(candidate) || /^\\\\[^\\]/.test(candidate)
      ? path.win32
      : candidate.startsWith('/')
        ? path.posix
        : null
    if (!pathApi?.isAbsolute(candidate)) return
    candidate = pathApi.normalize(candidate)
    const extension = pathApi.extname(pathApi.basename(candidate)).toLowerCase()
    const generatedFileExtensions = new Set([
      '.html', '.htm', '.pptx', '.docx', '.xlsx', '.pdf',
      '.png', '.jpg', '.jpeg', '.webp', '.avif',
    ])
    candidates.push({
      index,
      directory: generatedFileExtensions.has(extension) ? pathApi.dirname(candidate) : candidate,
    })
  }

  const quoted = new RegExp(`${connector}\\s*["'\u0060“‘]((?:[a-z]:[\\\\/]|/)[^\\r\\n"'\u0060”’<>|?*]+)["'\u0060”’]`, 'gi')
  for (const match of text.matchAll(quoted)) addCandidate(match.index, match[1])

  const unquoted = new RegExp(`${connector}\\s*((?:[a-z]:[\\\\/]|/)[^\\r\\n，。；;!?！？"'\u0060”’<>|?*]*)`, 'gi')
  for (const match of text.matchAll(unquoted)) addCandidate(match.index, match[1])

  // Keep the drive adjacent to a destination connector. A broad gap here
  // turns “生成网站，读取 E 盘图片” into a false E-drive output request.
  const drive = /(?:写(?:入|到|至)|存(?:到|至)|保存(?:到|至)?|生成(?:到|至)|导出(?:到|至)|放(?:到|至)|(?:write|save|export)\s+(?:to|in))\s*([a-z])\s*(?:盘|drive\b)/gi
  for (const match of text.matchAll(drive)) {
    candidates.push({
      index: match.index,
      directory: isNegated(match.index) ? '' : `${match[1].toUpperCase()}:${path.sep}`,
    })
  }

  const configuredDefault = /(?:(?:使用|改用|用|恢复使用|回到|写到|保存到)\s*)?(?:默认(?:的)?(?:生成|输出|保存)?(?:目录|文件夹|位置|路径)|default\s+(?:output\s+)?(?:directory|folder|location|path))/gi
  for (const match of text.matchAll(configuredDefault)) {
    if (!isNegated(match.index)) candidates.push({ index: match.index, directory: '' })
  }

  candidates.sort((left, right) => left.index - right.index)
  const selected = candidates.at(-1)
  return selected
    ? { hasDirective: true, directory: selected.directory }
    : { hasDirective: false, directory: '' }
}

/** @param {unknown} [prompt] @returns {string} */
export function requestedArtifactOutputDirectory(prompt = '') {
  return requestedArtifactOutputDirective(prompt).directory
}
