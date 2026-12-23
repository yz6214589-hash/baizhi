/**
 * 白纸 (Baizhi) Direct API Adapter
 * Supports:
 * - OpenAI Compatible Chat Completions (POST /chat/completions)
 * - OpenAI Compatible Responses API (POST /responses)
 *
 * Strict isolation guarantees:
 * - Zero system/developer prompt injected
 * - Zero tools / functions / MCP definitions
 * - Strict top-level payload whitelist
 * - redirect: 'error', cache: 'no-store', credentials: 'omit'
 * - Never leaks API keys or raw upstream error bodies
 */

import {
  CONNECTION_PROTOCOLS,
  normalizeEndpointUrl,
  sanitizeMessages,
  redactErrorMessage
} from './state.mjs'

export function resolveDirectUrls(protocol, baseUrl) {
  const normalized = normalizeEndpointUrl(baseUrl)
  if (!normalized) return null

  if (protocol === CONNECTION_PROTOCOLS.OPENAI_RESPONSES) {
    let chatUrl
    let modelsUrl
    if (normalized.endsWith('/responses')) {
      chatUrl = normalized
      modelsUrl = normalized.slice(0, -'/responses'.length) + '/models'
    } else {
      chatUrl = normalized + '/responses'
      modelsUrl = normalized + '/models'
    }
    return { chatUrl, modelsUrl }
  }

  // Default: openai-chat
  let chatUrl
  let modelsUrl
  if (normalized.endsWith('/chat/completions')) {
    chatUrl = normalized
    modelsUrl = normalized.slice(0, -'/chat/completions'.length) + '/models'
  } else {
    chatUrl = normalized + '/chat/completions'
    modelsUrl = normalized + '/models'
  }
  return { chatUrl, modelsUrl }
}

export function buildDirectHeaders(protocol, apiKey) {
  const headers = {
    'Content-Type': 'application/json'
  }
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`
  }
  return headers
}

/**
 * Build a strictly whitelisted request body with ZERO system prompt and ZERO tools.
 */
export function buildDirectPayload(protocol, model, messages, { stream = true } = {}) {
  const clean = sanitizeMessages(messages)
  if (!clean) throw new Error('消息格式无效，仅允许非空 user / assistant 文本消息')
  const trimmedModel = typeof model === 'string' ? model.trim() : ''
  if (!trimmedModel) throw new Error('模型名称不能为空')

  if (protocol === CONNECTION_PROTOCOLS.OPENAI_RESPONSES) {
    const body = {
      model: trimmedModel,
      input: clean,
      store: false
    }
    if (stream) body.stream = true
    return body
  }

  // openai-chat
  const body = {
    model: trimmedModel,
    messages: clean
  }
  if (stream) body.stream = true
  return body
}

function extractTextFromNonStreamJson(protocol, data) {
  if (!data || typeof data !== 'object') return ''

  if (protocol === CONNECTION_PROTOCOLS.OPENAI_RESPONSES) {
    if (typeof data.output_text === 'string') return data.output_text
    if (Array.isArray(data.output)) {
      const parts = []
      for (const item of data.output) {
        if (item?.type === 'message' && Array.isArray(item.content)) {
          for (const block of item.content) {
            if ((block?.type === 'output_text' || block?.type === 'text') && typeof block.text === 'string') {
              parts.push(block.text)
            }
          }
        }
      }
      return parts.join('')
    }
    return ''
  }

  // openai-chat
  const content = data.choices?.[0]?.message?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('')
  }
  return ''
}

function extractDeltaFromSseEvent(protocol, eventName, payload) {
  if (!payload || typeof payload !== 'object') return { delta: '', done: false, error: null }

  if (protocol === CONNECTION_PROTOCOLS.OPENAI_RESPONSES) {
    if (payload.type === 'error' || payload.type === 'response.failed') {
      return { delta: '', done: true, error: '上游服务返回流式错误' }
    }
    if (payload.type === 'response.output_text.delta' && typeof payload.delta === 'string') {
      return { delta: payload.delta, done: false, error: null }
    }
    if (payload.type === 'response.completed') {
      const fallbackText = extractTextFromNonStreamJson(protocol, payload.response || payload)
      return { delta: '', fallbackText, done: true, error: null }
    }
    return { delta: '', done: false, error: null }
  }

  // openai-chat
  if (payload.error) {
    return { delta: '', done: true, error: '上游服务返回流式错误' }
  }
  const choice = payload.choices?.[0]
  const delta = typeof choice?.delta?.content === 'string' ? choice.delta.content : ''
  const done = choice?.finish_reason === 'stop' || choice?.finish_reason === 'length'
  return { delta, done, error: null }
}

async function consumeSseResponse(response, protocol, { signal, onDelta }) {
  if (!response.body) throw new Error('未收到流式响应体')
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let fullText = ''
  let currentEvent = ''
  let dataLines = []

  const flushEvent = () => {
    if (!dataLines.length) {
      currentEvent = ''
      return false
    }
    const rawData = dataLines.join('\n').trim()
    const evt = currentEvent
    dataLines = []
    currentEvent = ''
    if (!rawData) return false
    if (rawData === '[DONE]') return true
    let parsed
    try {
      parsed = JSON.parse(rawData)
    } catch {
      return false
    }
    const extracted = extractDeltaFromSseEvent(protocol, evt, parsed)
    if (extracted.error) throw new Error(extracted.error)
    if (extracted.delta) {
      fullText += extracted.delta
      onDelta?.(extracted.delta, fullText)
    } else if (!fullText && extracted.fallbackText) {
      fullText = extracted.fallbackText
      onDelta?.(fullText, fullText)
    }
    return extracted.done
  }

  try {
    while (true) {
      if (signal?.aborted) {
        const err = new Error('请求已取消')
        err.code = 'cancelled'
        throw err
      }
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (line === '') {
          if (flushEvent()) {
            try { await reader.cancel() } catch {}
            return fullText
          }
          continue
        }
        if (line.startsWith(':')) continue
        if (line.startsWith('event:')) {
          currentEvent = line.slice(6).trim()
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart())
        }
      }
    }
    if (buffer.trim()) {
      if (buffer.startsWith('data:')) dataLines.push(buffer.slice(5).trimStart())
    }
    flushEvent()
    return fullText
  } finally {
    try { reader.releaseLock() } catch {}
  }
}

function classifyHttpError(status) {
  if (status === 401 || status === 403) return `认证失败 (HTTP ${status})，请检查 API Key 或权限配置`
  if (status === 404) return `接口或模型不存在 (HTTP 404)，请检查 Base URL 与模型名`
  if (status === 429) return `请求过于频繁或配额不足 (HTTP 429)，请稍后重试`
  if (status >= 500) return `上游服务暂时不可用 (HTTP ${status})，请稍后重试`
  return `服务返回 HTTP ${status}，请检查接口地址、协议类型或模型名`
}

export async function directSendChat({
  protocol,
  baseUrl,
  model,
  apiKey = '',
  messages,
  stream = true,
  signal,
  onDelta
}) {
  const urls = resolveDirectUrls(protocol, baseUrl)
  if (!urls) throw new Error('接口地址无效：仅支持 HTTPS，或本机回环地址使用 HTTP')

  const payload = buildDirectPayload(protocol, model, messages, { stream })
  const headers = buildDirectHeaders(protocol, apiKey)

  let response
  try {
    response = await fetch(urls.chatUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal,
      redirect: 'error',
      cache: 'no-store',
      credentials: 'omit'
    })
  } catch (err) {
    if (signal?.aborted || err?.name === 'AbortError') {
      const abortErr = new Error('请求已取消')
      abortErr.code = 'cancelled'
      throw abortErr
    }
    throw new Error(redactErrorMessage('网络连接失败或被重定向拦截，请检查地址与网络', [apiKey]))
  }

  if (!response.ok) {
    // Deliberately drain without exposing raw upstream error body to avoid leakage
    try { await response.body?.cancel() } catch {}
    throw new Error(classifyHttpError(response.status))
  }

  const contentType = (response.headers.get('content-type') || '').toLowerCase()
  if (stream && contentType.includes('text/event-stream')) {
    const text = await consumeSseResponse(response, protocol, { signal, onDelta })
    if (!text.trim()) throw new Error('模型未返回有效文本内容')
    return { text }
  }

  let data
  try {
    data = await response.json()
  } catch {
    throw new Error('响应格式无法解析，请确认所选协议与接口一致')
  }
  const text = extractTextFromNonStreamJson(protocol, data)
  if (!text.trim()) throw new Error('模型未返回有效文本内容')
  onDelta?.(text, text)
  return { text }
}

/**
 * List available models from a Direct API endpoint without creating sessions or sending prompts.
 */
export async function directListModels({ protocol, baseUrl, apiKey = '', signal }) {
  const urls = resolveDirectUrls(protocol, baseUrl)
  if (!urls) throw new Error('接口地址无效：仅支持 HTTPS，或本机回环地址使用 HTTP')

  const headers = {}
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`
  }

  let response
  try {
    response = await fetch(urls.modelsUrl, {
      method: 'GET',
      headers,
      signal,
      redirect: 'error',
      cache: 'no-store',
      credentials: 'omit'
    })
  } catch (err) {
    if (signal?.aborted || err?.name === 'AbortError') {
      const abortErr = new Error('请求已取消')
      abortErr.code = 'cancelled'
      throw abortErr
    }
    throw new Error(redactErrorMessage('连接失败，请检查接口地址与网络', [apiKey]))
  }

  if (!response.ok) {
    try { await response.body?.cancel() } catch {}
    throw new Error(classifyHttpError(response.status))
  }

  let data
  try {
    data = await response.json()
  } catch {
    throw new Error('模型列表响应不是有效的 JSON')
  }

  const rawList = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : []
  const models = [...new Set(
    rawList
      .map((item) => (typeof item === 'string' ? item : item?.id || item?.name || ''))
      .map((s) => String(s).trim())
      .filter(Boolean)
  )]

  return { ok: true, models }
}

/**
 * Stateless AI title suggestion using ONLY current session's committed messages.
 * Zero system prompt, zero tools, zero other session/draft/artifact data.
 */
export async function directSuggestTitle({ protocol, baseUrl, model, apiKey = '', messages, signal }) {
  const clean = sanitizeMessages(messages)
  if (!clean) throw new Error('当前会话暂无已提交消息，无法使用 AI 起名')

  const transcript = clean
    .map((m) => `${m.role === 'user' ? '用户' : '助手'}：${m.content.trim()}`)
    .join('\n\n')
    .slice(0, 3000)

  const promptMessage = [
    {
      role: 'user',
      content: `请根据下面这段对话生成一个简短中文标题（不超过16个字，不要引号、书名号、标点或解释，只输出标题本身）：\n\n${transcript}`
    }
  ]

  const result = await directSendChat({
    protocol,
    baseUrl,
    model,
    apiKey,
    messages: promptMessage,
    stream: false,
    signal
  })

  const title = cleanSuggestedTitle(result.text)
  if (!title) throw new Error('未生成有效标题，请手动输入')
  return { title }
}

export function cleanSuggestedTitle(raw) {
  return String(raw || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean)
    ?.replace(/^[#>*\-\s「『"'\u201c\u2018《【]+/, '')
    .replace(/[」』"'\u201d\u2019》】。！？!?.,:：\s]+$/, '')
    .replace(/\s+/g, ' ')
    .slice(0, 36) || ''
}
