/**
 * dsh-token-lock
 *
 * 只做一件事：给聊天留一层余额缓冲。
 *
 *  - 任务的会话（subagent / maoying* / 定时任务）每次模型步骤前检查账户余额；
 *  - 余额掉到「聊天预留」以下时，往任务会话写一条预定回复、结束这个 turn、
 *    有 goal 就暂停 goal；
 *  - 聊天会话永远不被这个插件拦，账户里剩下的预留额度都是聊天的。
 *
 * 余额来源，按顺序：
 *   1. DeepSeek 官方 /user/balance（用 DSH 凭据里的 DEEPSEEK_API_KEY）；
 *   2. 读不到时，用 dsh-whale-widget 缓存的 ~/.dsh/.dshw-usage.json 里的 lastBalance；
 *   3. 都读不到就放行（fail open），并在状态里说明。
 */

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'

export const name = 'token-lock'
export const inject = ['tools', 'credentials']

const HOME = os.homedir()
const DIR = path.join(HOME, '.dsh', 'token-lock')
const CONFIG_FILE = path.join(DIR, 'config.json')
const WHALE_USAGE_FILE = path.join(HOME, '.dsh', '.dshw-usage.json')
const BALANCE_URL = 'https://api.deepseek.com/user/balance'
const REFRESH_MS = 60_000
const STALE_MS = 10 * 60_000

const DEFAULT_CONFIG = {
  chatReserve: 5,
  reserveEnabled: true,
  // 默认只把 subagent 与定时任务算作「任务」；要把某些 agent preset 也算进来，
  // 在 ~/.dsh/token-lock/config.json 的 taskPresets 里填 preset 名（前缀匹配）。
  taskPresets: [],
  overrides: {},
  taskReply: '这个任务的花销超过了限制，无法继续（账户余额只剩 ¥{balance}，其中 ¥{reserve} 留给聊天），已自动暂停。聊天可以继续。',
}

function readJson(file, fallback) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (value && typeof value === 'object') return value
  } catch { /* missing or broken */ }
  return fallback
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  fs.renameSync(tmp, file)
}

function yuan(value) {
  return `¥${(Number(value) || 0).toFixed(2)}`
}

function normalizeMoney(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return undefined
  return Math.round(n * 100) / 100
}

export async function apply(ctx, rawConfig = {}) {
  fs.mkdirSync(DIR, { recursive: true })
  let config = { ...DEFAULT_CONFIG, ...readJson(CONFIG_FILE, {}) }

  const log = (message) => {
    try { ctx.logger?.info?.(`[token-lock] ${message}`) } catch { /* ignore */ }
  }
  const warn = (message) => {
    try { ctx.logger?.warn?.(`[token-lock] ${message}`) } catch { /* ignore */ }
  }

  // ---- 余额 ----
  let balance = undefined // { value, currency, source, at }
  let inflight

  const readWidgetBalance = () => {
    try {
      const stat = fs.statSync(WHALE_USAGE_FILE)
      const data = JSON.parse(fs.readFileSync(WHALE_USAGE_FILE, 'utf8'))
      const value = Number(data?.lastBalance)
      if (!Number.isFinite(value)) return undefined
      return { value, currency: 'CNY', source: 'whale-cache', at: stat.mtimeMs }
    } catch {
      return undefined
    }
  }

  const fetchApiBalance = async () => {
    try {
      const cred = await ctx.credentials?.resolve?.('DEEPSEEK_API_KEY')
      const key = cred?.value
      if (typeof key !== 'string' || key.length === 0) return undefined
      const response = await fetch(BALANCE_URL, {
        headers: { Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(8000),
      })
      if (!response.ok) return undefined
      const data = await response.json()
      const info = Array.isArray(data?.balance_infos) ? data.balance_infos[0] : undefined
      const value = Number(info?.total_balance)
      if (!Number.isFinite(value)) return undefined
      return { value, currency: String(info?.currency || 'CNY'), source: 'api', at: Date.now() }
    } catch {
      return undefined
    }
  }

  const refreshBalance = (force = false) => {
    if (inflight !== undefined) return inflight
    if (!force && balance !== undefined && Date.now() - balance.at < REFRESH_MS) return Promise.resolve(balance)
    inflight = (async () => {
      const api = await fetchApiBalance()
      if (api !== undefined) {
        balance = api
      } else {
        const cached = readWidgetBalance()
        if (cached !== undefined) balance = cached
      }
      return balance
    })().finally(() => { inflight = undefined })
    return inflight
  }

  const balanceText = () => {
    if (balance === undefined) return '读不到（放行）'
    const age = Date.now() - balance.at
    const fresh = age < STALE_MS ? '' : `（${Math.round(age / 60000)} 分钟前，可能已过期）`
    return `${yuan(balance.value)}${fresh}`
  }

  // ---- 分类 ----
  const classify = (agent, messages) => {
    const header = agent.session.header || {}
    if (header.parentSession || header.origin === 'subagent' || Number(header.delegationDepth || 0) > 0) return 'task'
    const preset = String(header.agentPreset || '')
    const fields = Array.isArray(config.taskPresets) ? config.taskPresets : DEFAULT_CONFIG.taskPresets
    if (preset && fields.some(p => preset === p || preset.startsWith(`${p}-`))) return 'task'
    if (Array.isArray(messages) && messages.some(m => m?.source?.kind === 'schedule')) return 'task'
    return 'chat'
  }

  const poolOf = (agent, messages) => {
    const sid = String(agent?.session?.id ?? 'unknown')
    const override = config.overrides?.[sid]
    if (override === 'chat' || override === 'task') return override
    return classify(agent, messages)
  }

  const notified = new Map()

  const appendNotice = async (agent, turn, step, text) => {
    const message = await createNotice([{ type: 'text', text }])
    agent.session.append('assistant/message', { turn, step, message, stream: [] }, { surfaceOp: 'append' })
  }

  const pauseGoal = (agent) => {
    try {
      const goals = ctx.get?.('goals') ?? ctx.goals
      const view = goals?.get?.(agent)
      if (view && view.phase === 'active' && view.id !== undefined) {
        goals.pause(agent, { id: view.id, revision: view.revision })
        log(`暂停 goal ${view.id}`)
      }
    } catch (error) {
      warn(`暂停 goal 失败：${error?.message ?? error}`)
    }
  }

  const notifyOnce = async (agent, payload, reserve) => {
    const sid = String(agent?.session?.id ?? 'unknown')
    const d = new Date()
    const day = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
    if (notified.get(sid) === day) return
    notified.set(sid, day)
    const template = config.taskReply
    const text = String(template || DEFAULT_CONFIG.taskReply)
      .replaceAll('{balance}', (Number(balance?.value) || 0).toFixed(2))
      .replaceAll('{reserve}', (Number(reserve) || 0).toFixed(2))
    try {
      await appendNotice(agent, payload.turn, payload.step, text)
    } catch (error) {
      warn(`写预定回复失败：${error?.message ?? error}`)
    }
    log(`余额 ${yuan(balance?.value ?? 0)} 已到聊天预留 ${yuan(reserve)}，拦截会话 ${sid}`)
  }

  const gate = async (payload) => {
    const agent = payload.agent
    if (!agent?.session) return undefined
    if (config.reserveEnabled === false) return undefined
    if (poolOf(agent, payload.messages) !== 'task') return undefined
    const reserve = normalizeMoney(config.chatReserve) ?? 0
    if (reserve <= 0) return undefined
    const current = await refreshBalance()
    if (current === undefined) return undefined
    // 余额数据太旧就不拦，避免挂件关掉后一直卡住任务。
    if (Date.now() - current.at > STALE_MS) return undefined
    if (current.value > reserve) {
      notified.delete(String(agent.session.id))
      return undefined
    }
    await notifyOnce(agent, payload, reserve)
    pauseGoal(agent)
    return { kind: 'reject' }
  }

  ctx.on('agent/pre-step', async (payload, next) => {
    try {
      const decision = await gate(payload)
      if (decision !== undefined) return decision
    } catch (error) {
      warn(`pre-step 检查失败：${error?.message ?? error}`)
    }
    return next()
  }, { prepend: true })

  const stateText = (agent) => {
    const reserve = normalizeMoney(config.chatReserve) ?? 0
    const current = balance
    const stale = current !== undefined && Date.now() - current.at > STALE_MS
    const blocked = current !== undefined && !stale && current.value <= reserve
    const lines = [
      '聊天余额缓冲',
      `账户余额：${balanceText()}`,
      `聊天预留：${yuan(reserve)}（余额掉到这个数以下时，任务停、聊天继续）`,
      `预留开关：${config.reserveEnabled === false ? '已关闭（任务可以用全部余额）' : '已开启'}`,
      `任务：${config.reserveEnabled === false ? '不拦（预留已关闭）' : stale ? '余额数据过期，暂不拦（放行）' : blocked ? '已暂停（余额已到预留线）' : '正常（余额高于预留线）'}`,
    ]
    if (agent?.session) {
      const sid = String(agent.session.id)
      const header = agent.session.header || {}
      lines.push(`当前会话：${poolOf(agent, []) === 'task' ? '任务' : '聊天'}池（${sid}，preset=${header.agentPreset ?? '无'}）`)
    }
    if (current !== undefined) {
      const age = Math.max(0, Math.round((Date.now() - current.at) / 1000))
      lines.push(`余额来源：${current.source === 'api' ? 'DeepSeek 余额接口' : '鲸鱼挂件缓存'}（${age} 秒前读取）`)
    } else {
      lines.push('余额来源：读不到，当前不拦任务')
    }
    lines.push(`配置：${CONFIG_FILE}`)
    return lines.join('\n')
  }

  try {
    ctx.tools.register({
      name: 'token_lock',
      description: '查看或调整聊天余额缓冲：给聊天预留一笔钱，账户余额低于这笔钱时任务自动暂停，聊天不受影响。'
        + 'status 查看余额与预留；set 修改预留；mark 把当前会话标成 chat/task；refresh 立即刷新余额。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: {
            type: 'string',
            enum: ['status', 'set', 'mark', 'refresh'],
            description: 'status=查看，set=改预留，mark=标注当前会话，refresh=立即刷新余额。',
          },
          chatReserve: { type: 'number', description: '给聊天预留多少元（默认 5）。余额低于它时任务暂停。' },
          taskPresets: {
            type: 'array',
            items: { type: 'string' },
            description: '哪些 agentPreset 前缀算任务，默认 ["maoying"]。',
          },
          pool: { type: 'string', enum: ['chat', 'task'], description: 'mark 时的目标池。' },
          taskReply: { type: 'string', description: '任务被暂停时写入的预定回复，可用 {balance}/{reserve}。' },
        },
        required: ['action'],
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { text: { type: 'string' } },
          required: ['text'],
        },
        render: (_args, value) => [{ type: 'text', text: value.text }],
      },
      async execute(args, exec) {
        const agent = exec?.agent
        const action = args.action
        if (action === 'refresh') {
          await refreshBalance(true)
          return { text: stateText(agent) }
        }
        if (action === 'set') {
          const patch = {}
          const reserve = normalizeMoney(args.chatReserve)
          if (reserve !== undefined) patch.chatReserve = reserve
          if (Array.isArray(args.taskPresets)) patch.taskPresets = args.taskPresets.filter(v => typeof v === 'string' && v.length > 0)
          if (typeof args.taskReply === 'string' && args.taskReply.length > 0) patch.taskReply = args.taskReply
          config = { ...config, ...patch }
          try { writeJson(CONFIG_FILE, config) } catch (error) { warn(`保存配置失败：${error?.message ?? error}`) }
          return { text: `已更新配置。\n${stateText(agent)}` }
        }
        if (action === 'mark') {
          if (!agent?.session) return { text: '当前没有可标注的会话。' }
          const pool = args.pool === 'task' ? 'task' : 'chat'
          const sid = String(agent.session.id)
          config.overrides = { ...(config.overrides || {}), [sid]: pool }
          notified.delete(sid)
          try { writeJson(CONFIG_FILE, config) } catch (error) { warn(`保存配置失败：${error?.message ?? error}`) }
          return { text: `已把会话 ${sid} 标为${pool === 'task' ? '任务' : '聊天'}池。\n${stateText(agent)}` }
        }
        if (balance === undefined) await refreshBalance()
        return { text: stateText(agent) }
      },
    })
  } catch (error) {
    warn(`注册 token_lock 工具失败：${error?.message ?? error}`)
  }

  // 聊天预留的开关：客户端芯片通过 /reserve 命令调用，和工具共用同一份 config。
  try {
    const commands = ctx.get?.('commands')
    if (commands === undefined || commands === null) throw new Error('commands service unavailable')
    commands.register({
      name: 'reserve',
      description: '查看或开关聊天余额预留（on / off / toggle）',
      recordInput: false,
      handler: ({ rawInput }) => {
        const arg = String(rawInput || '').trim().toLowerCase()
        if (arg === 'on' || arg === 'off' || arg === 'toggle') {
          config.reserveEnabled = arg === 'toggle' ? config.reserveEnabled === false : arg === 'on'
          try { writeJson(CONFIG_FILE, config) } catch (error) { warn(`保存配置失败：${error?.message ?? error}`) }
          if (config.reserveEnabled === false) notified.clear()
          log(`聊天预留${config.reserveEnabled === false ? '已关闭' : '已开启'}`)
        }
        const reserve = normalizeMoney(config.chatReserve) ?? 0
        return { kind: 'success', text: `${config.reserveEnabled === false ? 'off' : 'on'}|${reserve}` }
      },
    })
  } catch (error) {
    warn(`注册 /reserve 命令失败：${error?.message ?? error}`)
  }

  // 启动时先取一次，避免第一个任务步骤没有余额可用。
  void refreshBalance(true)
  log(`已启动，聊天预留 ¥${normalizeMoney(config.chatReserve)}`)
}

let assistantFactoryPromise
async function loadAssistantFactory() {
  if (assistantFactoryPromise === undefined) {
    assistantFactoryPromise = import('@deepseek-ai/dsh-llm')
      .then(m => m.createAssistantMessage)
      .catch(() => undefined)
  }
  return assistantFactoryPromise
}

async function createNotice(content) {
  const factory = await loadAssistantFactory()
  if (typeof factory === 'function') {
    return factory({ content, source: { provider: 'token-lock', model: 'token-lock' } })
  }
  return {
    id: randomUUID(),
    role: 'assistant',
    content,
    source: { kind: 'model', provider: 'token-lock', model: 'token-lock' },
  }
}
