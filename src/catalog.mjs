import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { CONNECTION_PROTOCOLS } from './state.mjs'

/**
 * Parse comma/newline-separated Pi model filter patterns.
 * Accepts full IDs (e.g. "provider/model") or keyword substrings (e.g. "deepseek-v4-flash").
 */
export function parsePiModelFilter(raw) {
  const parts = Array.isArray(raw)
    ? raw.map((item) => String(item ?? ''))
    : String(raw ?? '').split(/[,，;；\r\n]+/)
  const seen = new Set()
  const rules = []
  for (const part of parts) {
    const token = part.trim()
    if (!token) continue
    const key = token.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    rules.push(token)
  }
  return rules
}

/**
 * Check whether a model ID matches the optional Pi model filter.
 * Empty filter matches all models.
 */
export function matchesPiModelFilter(modelId, filterRaw = '') {
  const id = typeof modelId === 'string' ? modelId.trim() : ''
  if (!id) return false
  const rules = parsePiModelFilter(filterRaw)
  if (!rules.length) return true
  const lowerId = id.toLowerCase()
  return rules.some((rule) => {
    const lowerRule = rule.toLowerCase()
    return lowerId === lowerRule || lowerId.includes(lowerRule)
  })
}

/**
 * Deduplicate discovered Pi model IDs and pin Pi's active default model to index 0 when present.
 */
export function orderPiModels(models, defaultModel = '') {
  if (!Array.isArray(models)) return []
  const unique = []
  const seen = new Set()
  for (const item of models) {
    const id = typeof item === 'string' ? item.trim() : ''
    if (!id || seen.has(id)) continue
    seen.add(id)
    unique.push(id)
  }
  const preferred = typeof defaultModel === 'string' ? defaultModel.trim() : ''
  if (preferred && seen.has(preferred)) {
    return [preferred, ...unique.filter((id) => id !== preferred)]
  }
  return unique
}

/**
 * Filter native Pi models strictly in-memory without modifying ~/.pi/agent/.
 * - Always pins Pi's active default model at index 0 before filtering.
 * - When filterRaw is empty, returns all discovered models.
 * - When filterRaw is provided, retains only models matching any comma/newline-separated ID or keyword.
 */
export function filterNativePiModels(models, filterRaw = '', defaultModel = '') {
  const ordered = orderPiModels(models, defaultModel)
  const rules = parsePiModelFilter(filterRaw)
  if (!rules.length) return ordered
  return ordered.filter((id) => matchesPiModelFilter(id, rules))
}

export const nativeRoutes = [
  {
    id: 'orca:pi',
    name: 'Pi',
    agent: 'pi',
    protocol: CONNECTION_PROTOCOLS.PI_RPC,
    defaultModel: '',
    piAgentDir: process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent'),
    version: '1'
  },
  { id: 'orca:claude', name: 'Claude CLI', agent: 'claude', protocol: 'claude', version: '1' }
]

export const claudeLimit = 'Claude CLI 无法保证移除固定系统提示。严格模式禁止发送。仅可明确接受固定身份提示后单次发送，不支持 AI 起名。'

const run = promisify(execFile)
async function query(agent) {
  const bundled = path.join(process.env.LOCALAPPDATA || os.homedir(), 'Programs', 'orca', 'resources', 'bin', 'orca.exe')
  const exe = process.platform === 'win32' && fs.existsSync(bundled) ? bundled : 'orca'
  const { stdout } = await run(exe, ['agent', 'models', '--environment', 'local', '--agent', agent, '--json'], {
    cwd: os.tmpdir(),
    timeout: 20000,
    windowsHide: true,
    maxBuffer: 4194304
  })
  return JSON.parse(stdout).result
}

export function createCatalog(fetch = query) {
  // Share concurrent calls only. A switch or manual refresh always consults Orca again.
  const pending = new Map()
  return async function list(agent) {
    if (!nativeRoutes.some((r) => r.agent === agent)) return { error: '未知 Harness' }
    if (pending.has(agent)) return pending.get(agent)
    const job = Promise.resolve()
      .then(() => fetch(agent))
      .then((data) => {
        if (data?.agent !== agent || !Array.isArray(data.models)) throw Error()
        const models = [
          ...new Set(
            data.models
              .map((m) => m.id)
              .filter((id) => typeof id === 'string' && id.trim() && !id.startsWith('-') && !/[\r\n\0]/.test(id))
          )
        ]
        if (!models.length) return { error: 'Orca 未返回模型，请检查原账号登录和模型配置后刷新。' }
        const selected = data.models.find((m) => m.isDefault && models.includes(m.id))
        return {
          models,
          defaultModel: selected?.id || '',
          fetchedAt: data.fetchedAt,
          limit: ''
        }
      })
      .catch(() => ({ error: '读取 Orca 模型目录失败，请检查本机 Orca 和原账号登录后刷新。' }))
      .finally(() => pending.delete(agent))
    pending.set(agent, job)
    return job
  }
}
