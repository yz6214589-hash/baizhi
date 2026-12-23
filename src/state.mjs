/**
 * 白纸 (Baizhi) shared state, validation, excerpt & Markdown handoff helpers.
 * Pure module safe for both browser panel and Node worker/tests.
 */

export const HANDOFF_FIELDS = [
  { key: 'goal', label: '目标', hint: '可选' },
  { key: 'decided', label: '已确定事项', hint: '可选' },
  { key: 'openQuestions', label: '未决问题', hint: '可选' },
  { key: 'nextSteps', label: '下一步', hint: '可选' },
  { key: 'excerpt', label: '选中原文', hint: '请保留原文' }
]

export const CONNECTION_PROTOCOLS = {
  OPENAI_CHAT: 'openai-chat',
  OPENAI_RESPONSES: 'openai-responses',
  PI_RPC: 'pi-rpc'
}

export const PROTOCOL_LABELS = {
  'openai-chat': 'OpenAI 兼容 (Chat Completions)',
  'openai-responses': 'OpenAI 兼容 (Responses API)',
  'pi-rpc': 'Pi 本地隔离模式 (JSONL RPC)'
}

export const CONNECTION_PRESETS = [
  {
    id: 'preset-openai-chat',
    label: 'OpenAI 兼容 (Chat Completions)',
    protocol: CONNECTION_PROTOCOLS.OPENAI_CHAT,
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    models: ['gpt-4o-mini', 'gpt-4o', 'o3-mini']
  },
  {
    id: 'preset-openai-responses',
    label: 'OpenAI 兼容 (Responses API)',
    protocol: CONNECTION_PROTOCOLS.OPENAI_RESPONSES,
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    models: ['gpt-4o-mini', 'gpt-4o', 'o3-mini']
  },
  {
    id: 'preset-pi-local',
    label: 'Pi 本地隔离模式 (JSONL RPC)',
    protocol: CONNECTION_PROTOCOLS.PI_RPC,
    baseUrl: '',
    defaultModel: '',
    models: []
  }
]

/**
 * Validate and normalize an HTTP(S) endpoint URL.
 * Allows https: everywhere; http: ONLY for loopback (localhost, 127.0.0.1, [::1]).
 * Rejects embedded credentials, query strings, and hash fragments.
 */
export function normalizeEndpointUrl(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  try {
    const url = new URL(trimmed)
    const host = url.hostname.toLowerCase()
    const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1'
    if (url.protocol !== 'https:' && !(isLoopback && url.protocol === 'http:')) return null
    if (url.username || url.password || url.search || url.hash) return null
    return url.href.replace(/\/+$/, '')
  } catch {
    return null
  }
}

/**
 * Strictly sanitize committed chat messages.
 * Only 'user' and 'assistant' roles with non-empty strings are permitted.
 * Rejects 'system', 'developer', 'tool', or any extra properties.
 */
export function sanitizeMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return null
  const clean = []
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') return null
    if (msg.role !== 'user' && msg.role !== 'assistant') return null
    if (typeof msg.content !== 'string' || !msg.content.trim()) return null
    clean.push({ role: msg.role, content: msg.content })
  }
  return clean
}

/**
 * Normalize line endings to \n for consistent clipboard/download output.
 */
export function normalizeNewlines(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n')
}

/**
 * Escape Markdown heading characters safely.
 */
export function escapeMarkdownHeading(text) {
  return normalizeNewlines(text)
    .replace(/\n+/g, ' ')
    .trim()
    .replace(/[&<>]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[ch]))
    .replace(/[\\`*_[\]!#]/g, '\\$&')
}

/**
 * Build a safe fenced code block whose backtick fence never collides with content.
 */
export function fencedBlock(value) {
  const normalized = normalizeNewlines(value)
  const content = normalized.trim() ? normalized : '（未填写）'
  const maxBackticks = (content.match(/`+/g) || []).reduce((max, run) => Math.max(max, run.length), 0)
  const fence = '`'.repeat(Math.max(3, maxBackticks + 1))
  return `${fence}\n${content}\n${fence}`
}

/**
 * Unified Markdown export for both "复制上下文" and "下载".
 * Guarantees byte-for-byte identical content across copy and file save.
 */
export function formatArtifactMarkdown(item) {
  const title = escapeMarkdownHeading(item?.title || '未命名制品')
  const sections = HANDOFF_FIELDS.map(({ key, label }) => {
    const raw = item?.[key] ?? item?.[label] ?? ''
    return `## ${label}\n\n${fencedBlock(raw)}`
  })
  return `# ${title}\n\n${sections.join('\n\n')}\n`
}

/**
 * Build a safe suggested filename ending in .md for files.saveAs.
 */
export function buildArtifactFilename(title) {
  const base = String(title || '')
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s-]+|[.\s-]+$/g, '')
    .slice(0, 48)
  return (base || 'baizhi-handoff') + '.md'
}

/**
 * Compute default title from excerpt's first non-empty line.
 */
export function defaultArtifactTitle(excerptText) {
  const firstLine = normalizeNewlines(excerptText)
    .split('\n')
    .map((l) => l.trim())
    .find(Boolean) || '未命名制品'
  return firstLine.slice(0, 32)
}

/**
 * Resolve the current excerpt range for a session.
 * 1. Highlighted text inside a message replaces message-level picks.
 * 2. Otherwise, if one or more messages are picked, concatenate them in original order.
 * 3. Otherwise, default to the latest assistant reply; if none, latest user message.
 * 4. Empty session -> null.
 */
export function resolveExcerptRange(messages, selectedIndices, highlightedText) {
  const list = Array.isArray(messages) ? messages : []
  if (!list.length) return null

  const trimmedPart = typeof highlightedText === 'string' ? highlightedText.trim() : ''
  if (trimmedPart) {
    const charCount = [...trimmedPart].length
    return {
      mode: 'highlight',
      label: `选中文字 · ${charCount} 字`,
      text: highlightedText,
      isCustom: true
    }
  }

  const picked = [...(selectedIndices || [])]
    .filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < list.length)
    .sort((a, b) => a - b)

  if (picked.length > 0) {
    return {
      mode: 'messages',
      label: `已选 ${picked.length} 条消息`,
      text: picked.map((idx) => list[idx].content).join('\n\n'),
      isCustom: true
    }
  }

  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].role === 'assistant' && list[i].content.trim()) {
      return {
        mode: 'default-reply',
        label: '最近一条回复',
        text: list[i].content,
        isCustom: false
      }
    }
  }

  const last = list[list.length - 1]
  return {
    mode: 'default-user',
    label: '最新一条提问',
    text: last.content,
    isCustom: false
  }
}

/**
 * Display name of a session.
 */
export function sessionDisplayTitle(session, fallbackIndex = 1) {
  if (session?.title && session.title.trim()) return session.title.trim()
  const firstUser = session?.messages?.find((m) => m.role === 'user')?.content?.trim()
  if (firstUser) {
    const clean = firstUser.replace(/\s+/g, ' ')
    return clean.length > 14 ? clean.slice(0, 14) + '…' : clean
  }
  return `新对话 ${fallbackIndex}`
}

/**
 * Determine whether a session is still in its initial blank state (editable Harness/Model selector).
 * Once the session has committed messages OR an in-flight first-turn request, route selection locks.
 */
export function isInitialBlankSession(session, isPending = false) {
  if (!session) return true
  const hasMessages = Array.isArray(session.messages) && session.messages.length > 0
  return !hasMessages && !Boolean(isPending)
}

/**
 * Determine whether switching connection/model requires confirming a new blank session.
 */
export function needsNewSessionOnSwitch(session, nextConnectionId, nextModel, draftText = '', isPending = false) {
  if (!session) return false
  const sameConn = (session.connectionId || '') === (nextConnectionId || '')
  const sameModel = (session.model || '') === (nextModel || '')
  if (sameConn && sameModel) return false
  const hasMessages = Array.isArray(session.messages) && session.messages.length > 0
  const hasDraft = typeof draftText === 'string' && draftText.trim().length > 0
  return hasMessages || hasDraft || Boolean(isPending)
}

/**
 * Redact potential secrets from error strings before displaying/logging.
 */
export function redactErrorMessage(message, secrets = []) {
  let out = String(message || '请求失败，请检查配置或网络连接')
  for (const s of secrets) {
    if (typeof s === 'string' && s.length >= 4) {
      out = out.split(s).join('[REDACTED]')
    }
  }
  return out
}
