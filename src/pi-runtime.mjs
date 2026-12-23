/**
 * 白纸 (Baizhi) Pi 1.10+ Local Isolated JSONL RPC Adapter
 *
 * Implements the verified Pi strict isolation contract:
 * - Per-session launch flags:
 *   --mode rpc --no-tools --no-mcp --no-extensions --no-skills
 *   --no-prompt-templates --no-themes --no-context-files --no-approve
 *   --system-prompt " " --extension <strip-system-ext.mjs>
 * - Session JSONL files strictly stored in plugin-owned dedicated sessions dir
 * - Bidirectional path guard: refuses resuming any file outside dedicated sessions dir
 * - Empty isolated cwd (no AGENTS.md / CLAUDE.md / .pi/skills)
 * - Scrubbed child process environment (no caller / Orca / workspace / unrelated keys)
 * - Never modifies global Pi settings or reads ordinary Pi sessions
 * - Never silently falls back to Direct API when Pi is unavailable
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { cleanSuggestedTitle } from './direct-api.mjs'
import { sanitizeMessages } from './state.mjs'

const STRIP_SYSTEM_EXT_SOURCE = `export default function (pi) {
  pi.on("before_agent_start", async () => {
    return { systemPrompt: "" };
  });
}
`

const CALLER_OR_HARNESS_ENV_RE =
  /^(ORCA_|CLAUDE_|CODEX_|ANTIGRAVITY_|VSCODE_|ELECTRON_|PI_CODING_AGENT_|PI_SESSION)/i

const PROXY_AND_TLS_ENV_KEYS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE'
]

const PI_PROVIDER_AUTH_ENV_KEYS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'DEEPSEEK_API_KEY',
  'DEEPSEEK_BASE_URL',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'OPENROUTER_API_KEY',
  'GROQ_API_KEY',
  'MISTRAL_API_KEY',
  'XAI_API_KEY',
  'CEREBRAS_API_KEY',
  'MINIMAX_API_KEY',
  'MOONSHOT_API_KEY',
  'KIMI_API_KEY',
  'DASHSCOPE_API_KEY',
  'ARK_API_KEY',
  'ZAI_API_KEY'
]

export function getDefaultPiRuntimeRoot() {
  const base =
    process.env.LOCALAPPDATA ||
    process.env.XDG_DATA_HOME ||
    path.join(os.tmpdir(), 'baizhi-plugin-data')
  return path.join(base, 'baizhi-plugin-pi')
}

export function ensurePiIsolationDirs(runtimeRoot = getDefaultPiRuntimeRoot()) {
  const root = path.resolve(runtimeRoot)
  const homeDir = path.join(root, 'home')
  const agentDir = path.join(root, 'agent')
  const sessionsDir = path.join(root, 'sessions')
  const emptyCwd = path.join(root, 'empty-cwd')
  const helperDir = path.join(root, 'helpers')
  const tmpDir = path.join(root, 'tmp')

  for (const dir of [
    root,
    homeDir,
    path.join(homeDir, 'AppData', 'Roaming'),
    path.join(homeDir, 'AppData', 'Local'),
    path.join(homeDir, '.config'),
    path.join(homeDir, '.local', 'share'),
    path.join(homeDir, '.cache'),
    agentDir,
    sessionsDir,
    emptyCwd,
    helperDir,
    tmpDir
  ]) {
    fs.mkdirSync(dir, { recursive: true })
  }

  // Keep strip-system-ext.mjs strictly OUTSIDE agentDir/extensions/
  const stripExtPath = path.join(helperDir, 'strip-system-ext.mjs')
  if (!fs.existsSync(stripExtPath) || fs.readFileSync(stripExtPath, 'utf8') !== STRIP_SYSTEM_EXT_SOURCE) {
    fs.writeFileSync(stripExtPath, STRIP_SYSTEM_EXT_SOURCE, 'utf8')
  }

  return { root, homeDir, agentDir, sessionsDir, emptyCwd, stripExtPath, tmpDir }
}

/**
 * Bidirectional guard: verify a sessionFile is strictly inside 白纸's dedicated sessionsDir.
 */
export function isInsideDirectory(targetPath, parentDir) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return false
  const resolvedParent = path.resolve(parentDir)
  const resolvedTarget = path.resolve(targetPath)
  const rel = path.relative(resolvedParent, resolvedTarget)
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel)
}

export function buildScrubbedPiEnv(
  dirs,
  { agentDirOverride = '', offline = false, inheritProviderAuth = !offline, extraEnv = {} } = {}
) {
  const env = {}
  const allowKeys = ['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'LANG', 'LC_ALL', ...PROXY_AND_TLS_ENV_KEYS]
  for (const key of allowKeys) {
    if (process.env[key]) env[key] = process.env[key]
  }
  if (inheritProviderAuth) {
    for (const key of PI_PROVIDER_AUTH_ENV_KEYS) {
      if (process.env[key]) env[key] = process.env[key]
    }
  }
  env.HOME = dirs.homeDir
  env.USERPROFILE = dirs.homeDir
  env.APPDATA = path.join(dirs.homeDir, 'AppData', 'Roaming')
  env.LOCALAPPDATA = path.join(dirs.homeDir, 'AppData', 'Local')
  env.XDG_CONFIG_HOME = path.join(dirs.homeDir, '.config')
  env.XDG_DATA_HOME = path.join(dirs.homeDir, '.local', 'share')
  env.XDG_CACHE_HOME = path.join(dirs.homeDir, '.cache')
  env.TEMP = dirs.tmpDir
  env.TMP = dirs.tmpDir
  env.NODE_DISABLE_COMPILE_CACHE = '1'
  env.PI_CODING_AGENT_DIR = agentDirOverride ? path.resolve(agentDirOverride) : dirs.agentDir
  env.PI_CODING_AGENT_SESSION_DIR = dirs.sessionsDir
  if (offline) env.PI_OFFLINE = '1'

  for (const [k, v] of Object.entries(extraEnv || {})) {
    if (
      !CALLER_OR_HARNESS_ENV_RE.test(k) &&
      !(offline && PI_PROVIDER_AUTH_ENV_KEYS.includes(k)) &&
      typeof v === 'string'
    ) {
      env[k] = v
    }
  }
  return env
}

/**
 * Unwrap a Windows npm/pnpm .cmd shim to its underlying JS entrypoint so we can spawn
 * process.execPath with shell:false (preventing cmd.exe from dropping `--system-prompt " "`).
 */
export function resolveWindowsCmdShimTarget(cmdPath) {
  try {
    const content = fs.readFileSync(cmdPath, 'utf8')
    const match =
      content.match(/"%dp0%\\([^"]+\.(?:c|m)?js)"/i) ||
      content.match(/"%~dp0\\?([^"]+\.(?:c|m)?js)"/i) ||
      content.match(/%~dp0\\?([^\s"]+\.(?:c|m)?js)/i)
    if (!match) return null
    const resolved = path.resolve(path.dirname(cmdPath), match[1])
    return fs.existsSync(resolved) ? resolved : null
  } catch {
    return null
  }
}

/**
 * Resolve how to spawn a Pi executable path (Node JS bundle, Windows .cmd shim, or native binary).
 */
export function resolvePiSpawnSpec(executablePath) {
  // Orca may run the worker in Electron. Its executable is not the Node CLI.
  const systemNode = path.join(process.env.ProgramFiles || 'C:/Program Files', 'nodejs', 'node.exe')
  const node = /^node(?:\.exe)?$/i.test(path.basename(process.execPath))
    ? process.execPath
    : process.platform === 'win32' && fs.existsSync(systemNode)
      ? systemNode
      : 'node'
  const target = String(executablePath || '').trim()
  if (!target) return null
  const ext = path.extname(target).toLowerCase()
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    return { command: node, prefixArgs: [target], resolvedPath: target, shell: false }
  }
  if (process.platform === 'win32' && (ext === '.cmd' || ext === '.bat')) {
    const unwrapped = resolveWindowsCmdShimTarget(target)
    if (unwrapped) {
      return { command: node, prefixArgs: [unwrapped], resolvedPath: unwrapped, shell: false }
    }
    return { command: target, prefixArgs: [], resolvedPath: target, shell: true }
  }
  return { command: target, prefixArgs: [], resolvedPath: target, shell: false }
}

function runQuickProcess(spec, args, { cwd, env, timeoutMs = 8000 }) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }

    let child
    try {
      child = spawn(spec.command, [...spec.prefixArgs, ...args], {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: spec.shell
      })
    } catch (err) {
      return finish({ ok: false, code: -1, stdout: '', stderr: err?.message || String(err) })
    }

    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      try { child.kill() } catch {}
      finish({ ok: false, code: -1, stdout, stderr: '检查 Pi 版本超时' })
    }, timeoutMs)

    child.stdout?.on('data', (d) => { stdout += d.toString('utf8') })
    child.stderr?.on('data', (d) => { stderr += d.toString('utf8') })
    child.on('error', (err) => finish({ ok: false, code: -1, stdout, stderr: err?.message || String(err) }))
    child.on('close', (code) => finish({ ok: code === 0, code, stdout: stdout.trim(), stderr: stderr.trim() }))
  })
}

async function locatePiOnPath(dirs, env) {
  const lookupCmd = process.platform === 'win32' ? 'where.exe' : 'which'
  const res = await runQuickProcess(
    { command: lookupCmd, prefixArgs: [], shell: false },
    ['pi'],
    { cwd: dirs.emptyCwd, env, timeoutMs: 4000 }
  )
  if (!res.ok || !res.stdout) return null
  const lines = res.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  // On Windows, prefer .cmd / .exe over extensionless sh shim
  if (process.platform === 'win32') {
    return lines.find((p) => /\.(cmd|exe|bat)$/i.test(p)) || lines[0] || null
  }
  return lines[0] || null
}

function locatePiInStandardBins() {
  const home = os.homedir()
  const candidates = process.platform === 'win32'
    ? [
        path.join(home, '.pi', 'agent', 'bin', 'pi.cmd'),
        path.join(home, '.pi', 'agent', 'bin', 'pi.exe'),
        process.env.APPDATA ? path.join(process.env.APPDATA, 'npm', 'pi.cmd') : '',
        process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'pnpm', 'pi.cmd') : '',
        path.join(home, '.local', 'bin', 'pi.exe'),
        path.join(home, '.local', 'bin', 'pi.cmd')
      ]
    : [
        path.join(home, '.pi', 'agent', 'bin', 'pi'),
        path.join(home, '.local', 'bin', 'pi'),
        '/usr/local/bin/pi',
        '/opt/homebrew/bin/pi'
      ]
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate
  }
  return null
}

/**
 * Detect whether a local Pi executable is available.
 * Never falls back silently to Direct API.
 */
export async function detectPiRuntime({ executablePath = '', runtimeRoot = getDefaultPiRuntimeRoot() } = {}) {
  const dirs = ensurePiIsolationDirs(runtimeRoot)
  const env = buildScrubbedPiEnv(dirs, { offline: true })

  let candidate = String(executablePath || '').trim()
  let detectionMethod = 'explicit'
  if (candidate) {
    if (!fs.existsSync(candidate)) {
      return {
        available: false,
        executablePath: candidate,
        detectionMethod,
        version: null,
        reason: `指定的 Pi 可执行文件不存在：${candidate}`,
        guidance: '请检查 Pi 可执行路径是否正确，或切换为「直连 API」连接模式（OpenAI 兼容）。'
      }
    }
  } else {
    candidate = (await locatePiOnPath(dirs, env)) || ''
    detectionMethod = 'path'
    if (!candidate) {
      candidate = locatePiInStandardBins() || ''
      detectionMethod = 'standard-bin'
    }
    if (!candidate) {
      return {
        available: false,
        executablePath: '',
        detectionMethod: 'none',
        version: null,
        reason: '未在系统 PATH 或常见全局目录中检测到本地 Pi CLI（@earendil-works/pi-coding-agent）',
        guidance: '请在连接设置中填写本机 Pi 可执行路径（如 pi.cmd 或 cli.js），或直接切换到「直连 API」模式使用。'
      }
    }
  }

  const spec = resolvePiSpawnSpec(candidate)
  const probe = await runQuickProcess(spec, ['--version'], { cwd: dirs.emptyCwd, env })
  if (!probe.ok) {
    return {
      available: false,
      executablePath: candidate,
      detectionMethod,
      version: null,
      reason: '检测到 Pi 路径但无法正常运行（--version 检查失败）',
      guidance: '请确认所选路径指向有效的 Pi 1.10+ 可执行文件，或切换为「直连 API」模式。'
    }
  }

  return {
    available: true,
    executablePath: candidate,
    resolvedEntry: spec.resolvedPath,
    detectionMethod,
    version: probe.stdout.split(/\r?\n/)[0]?.trim() || 'unknown',
    sessionsDir: dirs.sessionsDir,
    reason: '',
    guidance: ''
  }
}

/**
 * Build the exact verified Pi 1.10+ strict isolation RPC arguments.
 */
export function buildPiIsolatedRpcArgs({
  stripExtPath,
  sessionsDir,
  noSession = false,
  sessionFile = '',
  provider = '',
  model = '',
  offline = false
}) {
  const args = [
    '--mode', 'rpc',
    '--no-tools',
    '--no-mcp',
    '--no-extensions',
    '--no-skills',
    '--no-prompt-templates',
    '--no-themes',
    '--no-context-files',
    '--no-approve',
    '--system-prompt', ' ',
    '--extension', stripExtPath
  ]
  if (offline) args.push('--offline')
  if (noSession) {
    args.push('--no-session')
  } else {
    args.push('--session-dir', sessionsDir)
    if (sessionFile) {
      args.push('--session', sessionFile)
    }
  }
  if (provider) args.push('--provider', provider)
  if (model) args.push('--model', model)
  return args
}

/**
 * Lightweight JSONL RPC client for Pi 1.10+ isolated sessions.
 */
class PiIsolatedRpcClient {
  constructor(spec, args, { cwd, env, onEvent }) {
    this.child = spawn(spec.command, [...spec.prefixArgs, ...args], {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: spec.shell
    })
    this.stderr = ''
    this.buffer = Buffer.alloc(0)
    this.waiters = []
    this.closed = false
    this.onEvent = onEvent

    this.child.stderr?.on('data', (chunk) => {
      this.stderr += chunk.toString('utf8')
      if (this.stderr.length > 8192) this.stderr = this.stderr.slice(-8192)
    })

    // Strict LF framing per Pi RPC protocol
    this.child.stdout?.on('data', (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk])
      let idx
      while ((idx = this.buffer.indexOf(0x0a)) !== -1) {
        let lineBuf = this.buffer.subarray(0, idx)
        this.buffer = this.buffer.subarray(idx + 1)
        if (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d) {
          lineBuf = lineBuf.subarray(0, lineBuf.length - 1)
        }
        const line = lineBuf.toString('utf8').trim()
        if (!line) continue
        let rec
        try {
          rec = JSON.parse(line)
        } catch {
          continue
        }
        this.onEvent?.(rec)
        for (let i = this.waiters.length - 1; i >= 0; i--) {
          const waiter = this.waiters[i]
          if (waiter.predicate(rec)) {
            clearTimeout(waiter.timer)
            this.waiters.splice(i, 1)
            waiter.resolve(rec)
          }
        }
      }
    })

    this.exitPromise = new Promise((resolve) => {
      this.child.on('error', (err) => {
        this.closed = true
        this._rejectAll(err)
        resolve({ code: -1, signal: null })
      })
      this.child.on('close', (code, signal) => {
        this.closed = true
        this._rejectAll(new Error(`Pi RPC 进程提前退出 (code=${code ?? 'null'})`))
        resolve({ code, signal })
      })
    })
  }

  _rejectAll(err) {
    while (this.waiters.length) {
      const waiter = this.waiters.pop()
      clearTimeout(waiter.timer)
      waiter.reject(err)
    }
  }

  waitFor(predicate, timeoutMs = 60000, label = 'event') {
    if (this.closed) return Promise.reject(new Error(`Pi RPC 已关闭，无法等待 ${label}`))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.timer === timer)
        if (idx >= 0) this.waiters.splice(idx, 1)
        reject(new Error(`等待 Pi 响应超时 (${label})`))
      }, timeoutMs)
      this.waiters.push({ predicate, resolve, reject, timer })
    })
  }

  async sendCommand(cmd, timeoutMs = 30000) {
    if (this.closed) throw new Error('Pi RPC 进程已关闭')
    const id = cmd.id || `bz-${crypto.randomUUID().slice(0, 8)}`
    const responsePromise = this.waitFor(
      (rec) => rec.type === 'response' && rec.id === id,
      timeoutMs,
      `response:${cmd.type}`
    )
    this.child.stdin.write(JSON.stringify({ ...cmd, id }) + '\n')
    return await responsePromise
  }

  async abortAndClose() {
    if (!this.closed) {
      try {
        this.child.stdin.write(JSON.stringify({ type: 'abort', id: `abort-${Date.now()}` }) + '\n')
      } catch {}
    }
    await this.close()
  }

  async close() {
    if (!this.closed) {
      try { this.child.stdin.end() } catch {}
    }
    await Promise.race([
      this.exitPromise,
      new Promise((resolve) =>
        setTimeout(() => {
          try { this.child.kill() } catch {}
          resolve()
        }, 3000)
      )
    ])
  }
}

// Pi accepts arbitrary model IDs on the command line, including IDs absent from its registry.
async function verifyPiRoute(client, provider, model) {
  const matches = (m) => m?.provider === provider && m?.id === model
  const registry = await client.sendCommand({ type: 'get_available_models' }, 15000)
  if (!provider || !registry.success || !registry.data?.models?.some(matches)) {
    throw new Error(
      `模型 ${provider ? `${provider}/${model}` : model} 在本机严格隔离 Pi 中不可用（未配置该供应商凭据），请刷新目录或点「+」新建空白会话切换其他可用模型。`
    )
  }
  const actual = await client.sendCommand({ type: 'get_state' }, 10000)
  if (!actual.success || !matches(actual.data?.model)) {
    throw new Error('Pi 未能匹配所选模型，已阻止发送。请检查原 Pi 账号权限并刷新目录。')
  }
  return typeof actual.data?.sessionFile === 'string' ? actual.data.sessionFile : ''
}

export function classifyPiRpcError(raw, { provider = '', model = '' } = {}) {
  const s = String(raw || '')
  const target = provider && model ? `${provider}/${model}` : (model || provider || '')
  const tag = target ? ` (${target})` : ''
  if (/no api key/i.test(s)) {
    return `Pi 未配置 ${provider || '该'} 供应商凭据，请在原 Pi 账号完成登录后刷新，或点「+」新建空白会话切换其他可用模型`
  }
  if (/usage.?limit|limit.*reached|insufficient_quota|\b429\b|rate.?limit|quota/i.test(s)) {
    return `Pi 模型${tag} 已达到使用限额或配额上限，请稍后重试，或点「+」新建空白会话切换其他可用模型`
  }
  if (/signed out|refresh token revoked|refused.*sign-in/i.test(s)) {
    return `本地代理${provider ? ` (${provider})` : ''} 的上游账号授权已失效或被登出，请在原 Pi 账号 / 代理中重新登录，或重试 / 点「+」新建空白会话切换其他可用模型`
  }
  if (/\b401\b|\b403\b|authentication_error|invalid.*key|unauthorized|expired|oauth/i.test(s)) {
    return `Pi 模型${tag} 认证失败 (HTTP 401/403)，请在原 Pi 账号重新登录或检查模型权限，或点「+」新建空白会话切换其他可用模型`
  }
  if (/\b404\b|not.?found|unknown model|model.*not.*exist/i.test(s)) {
    return `Pi 模型${tag} 不存在或端点不可用 (HTTP 404)，请刷新目录或切换其他模型`
  }
  if (/econnrefused|fetch failed|enotfound|etimedout|socket hang up|network/i.test(s)) {
    return `无法连接到 Pi 模型端点${tag}，请检查本地代理或网络状态后重试`
  }
  if (/超时|timeout/i.test(s)) {
    return `等待 Pi 模型${tag} 响应超时，请稍后重试或切换其他模型`
  }
  return `Pi 模型${tag} 返回错误，请检查模型配置或点「+」新建空白会话切换其他可用模型`
}

function extractPiMessageText(message) {
  if (!message) return ''
  if (typeof message.content === 'string') return message.content
  if (Array.isArray(message.content)) {
    return message.content
      .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('')
  }
  return ''
}

/**
 * Send one turn through an isolated Pi 1.10+ RPC process.
 * Persists the Pi session JSONL strictly inside 白纸's dedicated sessionsDir.
 */
export async function piSendChat({
  executablePath = '',
  agentDir = '',
  provider = '',
  model = '',
  offline = false,
  extraEnv = {},
  runtimeRoot = getDefaultPiRuntimeRoot(),
  strictRoute = false,
  providerSessionFile = '',
  promptText,
  signal,
  onDelta
}) {
  if (typeof promptText !== 'string' || !promptText.trim()) {
    throw new Error('消息内容不能为空')
  }

  const detection = await detectPiRuntime({ executablePath, runtimeRoot })
  if (!detection.available) {
    const err = new Error(detection.reason)
    err.code = 'pi_unavailable'
    err.guidance = detection.guidance
    throw err
  }

  const dirs = ensurePiIsolationDirs(runtimeRoot)

  // Bidirectional guard: if resuming an existing session file, it MUST live inside 白纸's sessionsDir AND exist!
  let validatedSessionFile = ''
  if (providerSessionFile) {
    if (!isInsideDirectory(providerSessionFile, dirs.sessionsDir)) {
      throw new Error('安全拦截：拒绝恢复白纸专用目录之外的 Pi 会话文件')
    }
    if (!fs.existsSync(providerSessionFile)) {
      throw new Error('原 Pi 会话文件已删除或不存在，拒绝静默回退到其他会话')
    }
    validatedSessionFile = path.resolve(providerSessionFile)
  }

  const spec = resolvePiSpawnSpec(detection.executablePath)
  const args = buildPiIsolatedRpcArgs({
    stripExtPath: dirs.stripExtPath,
    sessionsDir: dirs.sessionsDir,
    noSession: false,
    sessionFile: validatedSessionFile,
    provider,
    model,
    offline
  })
  const env = buildScrubbedPiEnv(dirs, {
    agentDirOverride: agentDir,
    inheritProviderAuth: !strictRoute && !offline,
    offline,
    extraEnv
  })

  let fullText = ''
  let lastAssistantMessage = null
  let rpcError = null
  let createdSessionFile = ''
  let succeeded = false

  const client = new PiIsolatedRpcClient(spec, args, {
    cwd: dirs.emptyCwd,
    env,
    onEvent: (rec) => {
      if (rec.type === 'message_update' && rec.assistantMessageEvent?.type === 'text_delta') {
        const delta = rec.assistantMessageEvent.delta
        if (typeof delta === 'string' && delta) {
          fullText += delta
          onDelta?.(delta, fullText)
        }
      } else if (rec.type === 'message_update' && rec.assistantMessageEvent?.type === 'error') {
        const msg = rec.assistantMessageEvent.error?.errorMessage || rec.assistantMessageEvent.reason
        if (msg && !rpcError) rpcError = msg
      } else if ((rec.type === 'message_end' || rec.type === 'turn_end') && rec.message?.role === 'assistant') {
        lastAssistantMessage = rec.message
        if (rec.message.errorMessage) {
          rpcError = rec.message.errorMessage
        }
      }
    }
  })

  const onAbort = () => {
    void client.abortAndClose()
  }
  signal?.addEventListener('abort', onAbort, { once: true })

  try {
    if (strictRoute) {
      createdSessionFile = await verifyPiRoute(client, provider, model)
    } else if (!validatedSessionFile) {
      try {
        const initState = await client.sendCommand({ type: 'get_state' }, 5000)
        if (typeof initState?.data?.sessionFile === 'string') {
          createdSessionFile = initState.data.sessionFile
        }
      } catch {}
    }
    const settledPromise = client.waitFor(
      (rec) => rec.type === 'agent_settled' || rec.type === 'agent_end',
      115000,
      'pi_agent_settled'
    )
    const promptResp = await client.sendCommand({ type: 'prompt', message: promptText }, 30000)
    if (!promptResp.success) {
      throw new Error(classifyPiRpcError(promptResp.error, { provider, model }))
    }
    const settled = await settledPromise
    if (settled.type === 'agent_end') {
      await new Promise((r) => setTimeout(r, 40))
    }

    if (signal?.aborted) {
      const err = new Error('请求已取消')
      err.code = 'cancelled'
      throw err
    }

    if (rpcError) {
      throw new Error(classifyPiRpcError(rpcError, { provider, model }))
    }

    const finalText = fullText || extractPiMessageText(lastAssistantMessage)
    if (!finalText.trim()) {
      throw new Error('Pi 未返回有效文本内容')
    }
    if (!fullText && finalText) {
      onDelta?.(finalText, finalText)
    }

    const stateResp = await client.sendCommand({ type: 'get_state' }, 10000)
    const state = stateResp?.data || stateResp || {}
    const sessionFile = typeof state.sessionFile === 'string' ? state.sessionFile : (validatedSessionFile || createdSessionFile)
    const sessionId = typeof state.sessionId === 'string' ? state.sessionId : null
    succeeded = true

    return {
      text: finalText,
      providerSessionId: sessionId,
      providerSessionFile: sessionFile && isInsideDirectory(sessionFile, dirs.sessionsDir) ? sessionFile : null
    }
  } catch (err) {
    if (signal?.aborted || err?.code === 'cancelled') {
      const abortErr = new Error('请求已取消')
      abortErr.code = 'cancelled'
      throw abortErr
    }
    throw err
  } finally {
    signal?.removeEventListener('abort', onAbort)
    await client.close()
    if (!succeeded && !validatedSessionFile && createdSessionFile) {
      deleteBaizhiPiSessionFile(createdSessionFile, runtimeRoot)
    }
  }
}

/**
 * List models from isolated Pi RPC using --no-session (zero session files, zero prompt requests).
 * Also queries get_state to obtain Pi's active configured default model.
 */
export async function piListModels({
  executablePath = '',
  agentDir = '',
  strictRoute = false,
  offline = false,
  extraEnv = {},
  runtimeRoot = getDefaultPiRuntimeRoot(),
  signal
} = {}) {
  const detection = await detectPiRuntime({ executablePath, runtimeRoot })
  if (!detection.available) {
    const err = new Error(detection.reason)
    err.code = 'pi_unavailable'
    err.guidance = detection.guidance
    throw err
  }

  const dirs = ensurePiIsolationDirs(runtimeRoot)
  const spec = resolvePiSpawnSpec(detection.executablePath)
  const args = buildPiIsolatedRpcArgs({
    stripExtPath: dirs.stripExtPath,
    sessionsDir: dirs.sessionsDir,
    noSession: true,
    offline
  })
  const env = buildScrubbedPiEnv(dirs, {
    agentDirOverride: agentDir,
    inheritProviderAuth: !strictRoute && !offline,
    offline,
    extraEnv
  })

  const client = new PiIsolatedRpcClient(spec, args, { cwd: dirs.emptyCwd, env })
  const onAbort = () => { void client.abortAndClose() }
  signal?.addEventListener('abort', onAbort, { once: true })

  try {
    const resp = await client.sendCommand({ type: 'get_available_models' }, 15000)
    if (!resp.success) throw new Error('无法读取 Pi 可用模型列表')
    const rawModels = resp.data?.models || resp.models || []
    const models = [...new Set(
      rawModels
        .map((m) => {
          if (typeof m === 'string') return m
          if (m?.provider && m?.id) return `${m.provider}/${m.id}`
          return m?.id || ''
        })
        .filter(Boolean)
    )]
    let defaultModel = ''
    try {
      const stateResp = await client.sendCommand({ type: 'get_state' }, 8000)
      const activeModel = stateResp?.data?.model
      if (activeModel?.provider && activeModel?.id) {
        const candidate = `${activeModel.provider}/${activeModel.id}`
        if (models.includes(candidate)) defaultModel = candidate
      }
    } catch {}
    return { ok: true, version: detection.version, models, defaultModel }
  } finally {
    signal?.removeEventListener('abort', onAbort)
    await client.close()
  }
}

/**
 * Stateless AI title generation via isolated Pi --no-session RPC.
 */
export async function piSuggestTitle({
  executablePath = '',
  strictRoute = false,
  agentDir = '',
  provider = '',
  model = '',
  offline = false,
  extraEnv = {},
  runtimeRoot = getDefaultPiRuntimeRoot(),
  messages,
  signal
}) {
  const clean = sanitizeMessages(messages)
  if (!clean) throw new Error('当前会话暂无已提交消息，无法使用 AI 起名')

  const detection = await detectPiRuntime({ executablePath, runtimeRoot })
  if (!detection.available) {
    const err = new Error(detection.reason)
    err.code = 'pi_unavailable'
    err.guidance = detection.guidance
    throw err
  }

  const dirs = ensurePiIsolationDirs(runtimeRoot)
  const spec = resolvePiSpawnSpec(detection.executablePath)
  const args = buildPiIsolatedRpcArgs({
    stripExtPath: dirs.stripExtPath,
    sessionsDir: dirs.sessionsDir,
    noSession: true,
    provider,
    model,
    offline
  })
  const env = buildScrubbedPiEnv(dirs, {
    agentDirOverride: agentDir,
    inheritProviderAuth: !strictRoute && !offline,
    offline,
    extraEnv
  })

  const transcript = clean
    .map((m) => `${m.role === 'user' ? '用户' : '助手'}：${m.content.trim()}`)
    .join('\n\n')
    .slice(0, 3000)
  const promptText = `请根据下面这段对话生成一个简短中文标题（不超过16个字，不要引号、书名号、标点或解释，只输出标题本身）：\n\n${transcript}`

  let fullText = ''
  let lastAssistantMessage = null
  const client = new PiIsolatedRpcClient(spec, args, {
    cwd: dirs.emptyCwd,
    env,
    onEvent: (rec) => {
      if (rec.type === 'message_update' && rec.assistantMessageEvent?.type === 'text_delta') {
        if (typeof rec.assistantMessageEvent.delta === 'string') fullText += rec.assistantMessageEvent.delta
      } else if (rec.type === 'message_end' && rec.message?.role === 'assistant') {
        lastAssistantMessage = rec.message
      }
    }
  })

  const onAbort = () => { void client.abortAndClose() }
  signal?.addEventListener('abort', onAbort, { once: true })

  try {
    if (strictRoute) await verifyPiRoute(client, provider, model)
    const settledPromise = client.waitFor(
      (rec) => rec.type === 'agent_settled' || rec.type === 'agent_end',
      60000,
      'pi_title_settled'
    )
    const resp = await client.sendCommand({ type: 'prompt', message: promptText }, 20000)
    if (!resp.success) throw new Error(classifyPiRpcError(resp.error, { provider, model }))
    const settled = await settledPromise
    if (settled.type === 'agent_end') await new Promise((r) => setTimeout(r, 40))
    if (lastAssistantMessage?.errorMessage) {
      throw new Error(classifyPiRpcError(lastAssistantMessage.errorMessage, { provider, model }))
    }
    const title = cleanSuggestedTitle(fullText || extractPiMessageText(lastAssistantMessage))
    if (!title) throw new Error('未生成有效标题，请手动输入')
    return { title }
  } finally {
    signal?.removeEventListener('abort', onAbort)
    await client.close()
  }
}

/**
 * Safely delete a 白纸 Pi session JSONL file ONLY if it is strictly inside sessionsDir.
 */
export function deleteBaizhiPiSessionFile(sessionFile, runtimeRoot = getDefaultPiRuntimeRoot()) {
  if (!sessionFile) return false
  const dirs = ensurePiIsolationDirs(runtimeRoot)
  if (!isInsideDirectory(sessionFile, dirs.sessionsDir)) return false
  try {
    if (fs.existsSync(sessionFile)) {
      fs.unlinkSync(sessionFile)
      return true
    }
  } catch {}
  return false
}
