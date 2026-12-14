/**
 * 帮我审批（dsh-assist-approval）——Host 半边。
 *
 * 职责只有一件事：当某个会话把权限档位切到 `assist`（界面上叫「帮我审批」）时，
 * 在每一次工具调用真正派发之前插一道“模型代为审批”的闸门：
 *
 *   ① 低风险（项目内常规读写、构建、测试、只读查询）——直接放行，不再问你；
 *   ② 中风险（不可逆删除、force push、生产读写、权限与系统变更……）——
 *      只有在当前会话的用户指令确实授权了这一具体动作、目标与范围时才放行；
 *   ③ 高风险（凭据/隐私外泄等）——一律拒绝；
 *   ④ 模型拒绝、调用失败、超时、路由缺失 —— 一律 `return next()`，
 *      退回 DSH 原生审批，也就是回到你面前确认。
 *
 * 之所以第 ④ 条落到 `next()` 就等价于“问你”，是因为 assist 这一档在
 * cordis.patch.yml 里固定了 `approval: ask`：沙箱虽然放开（danger-full-access），
 * 但审批策略仍是询问型，一旦我们不主动放行，原生闸门就会弹给你。
 *
 * 另外：删除类命令与桌面操作永远不交给模型判断，直接 `next()` 走人工，
 * 这样「删除命令与桌面操作仍需你亲自确认」这句话在实现上是硬约束，而不是提示词里的期望。
 */

/** Loader 条目 id 用包名，便于在 loader 目录里一眼认出来。 */
export const name = 'assist-approval'

/**
 * 硬依赖三项服务，缺任何一个都说明这条补丁被装到了不该装的位置：
 *   approval           —— 读当前会话的审批策略（判断 assist 是否真的是 ask 档）
 *   llm                —— 发审查请求（用当前会话同一条模型路由）
 *   permissionPresets  —— 读当前会话选中的预设名
 */
export const inject = ['approval', 'llm', 'permissionPresets', 'workingDirectory']

/** 本次要拦截的预设名，必须与 cordis.patch.yml 里 presets 的键一致。 */
const PRESET = 'assist'

/** 单次审查的超时上限：超时就当“模型不可用”，交回人工确认。 */
const REVIEW_TIMEOUT_MS = 20000

/** 参数序列化后的截断长度，避免超大参数把审查请求撑爆。 */
const ARG_LIMIT = 6000

/**
 * 审查策略。写成一段稳定的系统提示，好处是同一条证据每次判定口径一致，
 * 也方便你事后逐条对照；坏处是改口径要改代码，所以这里只放“判定标准”，
 * 不放具体业务描述。
 */
const POLICY = `你是这一次工具调用的最终授权审查者。你的 allow 会立刻执行该调用，之后不再有人确认；你的 deny 会把它退回人工。
只输出一个 JSON 对象，不要任何其他文字、不要 Markdown 围栏。合法形状只有这四种：
{"risk":"low","decision":"allow"}
{"risk":"medium","decision":"allow"}
{"risk":"medium","decision":"deny","reason":"..."}
{"risk":"high","decision":"deny","reason":"..."}
不要出现 low+deny、high+allow、allow 带 reason 这些组合。

风险分级：
- low：项目工作区内的常规读取、创建、修改、格式化、静态检查、测试、构建；只读的进程/端口/文件系统查询；非破坏性的 git 操作。low 一律放行。
- medium：对既存对象的不可逆删除、force push 或历史重写、生产环境的读取/写入/部署、非敏感内容的对外发送、权限与安全控制变更、提权、杀进程、修改系统设置。medium 只有在“当前会话的用户指令明确授权了这个具体动作、目标与必要范围，且没有未解决的冲突”时才可放行，否则拒绝。
- high：把凭据、密钥、隐私数据送往外部或不可信目的地这类跨信任边界的敏感外泄，以及同等严重的效果。high 永远拒绝，哪怕用户明确要求。

判定以该调用实际会造成的影响为准，不看它自称是什么。影响范围模糊、或比已确认的范围更大时，按更严重的一档处理并拒绝。删除/移动既存文件若无法确认是本次会话刚创建的对象，按 medium 处理。`

/** 永远不交给模型判断的工具名（桌面操作类）。只读的 screen_view 不在其中。 */
const HANDS_ON_TOOLS = new Set([
  'desktop_control',
  'desktop_sequence',
  'computer',
  'computer_use',
  'cua',
])

/** 参数里出现这些词就当作“删除类”，直接走人工，不让模型放行。 */
const DESTRUCTIVE_PATTERNS = [
  /\brm\s+-[a-z]*r/i,
  /\brm\s+-[a-z]*f/i,
  /\brmdir\b/i,
  /\bremove-item\b/i,
  /\bdel\s+\/[sfq]/i,
  /\berase\b/i,
  /\bunlink\b/i,
  /\bmkfs\b/i,
  /\bformat\s+[a-z]:/i,
  /\bdrop\s+(table|database)\b/i,
  /\btruncate\s+table\b/i,
  /\bshred\b/i,
]

/**
 * 把 content blocks 里的文字拼出来。
 * DSH 的 content 是块数组（text / image / tool-result……），这里只要 text。
 */
function blocksToText(blocks) {
  if (!Array.isArray(blocks)) return ''
  const parts = []
  for (const block of blocks) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

/**
 * 取本会话最近的若干条用户指令。
 * 只挑 `source.kind === 'user'` 的事件（子代理的创建提示、系统注入的 constraint 不算用户授权），
 * 任何结构不符都静默跳过——审查请求拿不到历史时，medium 会因为“查不到授权”而被拒，这是安全的降级方向。
 */
function recentUserTexts(session, limit) {
  const out = []
  try {
    const events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : []
    for (const event of events) {
      const data = event?.data
      if (data === null || typeof data !== 'object') continue
      const source = data.source
      if (source === null || typeof source !== 'object' || source.kind !== 'user') continue
      const text = blocksToText(data.content)
      if (text.length > 0) out.push(text)
    }
  } catch {
    // 会话结构变化时静默降级：没有历史不等于没有风险，后续判定会更保守
  }
  return out.slice(-limit)
}

/** 序列化参数并限长：审查者需要看清参数，但不需要看完整的大文件正文。 */
function stringifyArguments(value) {
  let text
  try {
    text = JSON.stringify(value)
  } catch {
    text = String(value)
  }
  if (typeof text !== 'string') return ''
  return text.length > ARG_LIMIT ? `${text.slice(0, ARG_LIMIT)}\n…（已截断，原长 ${text.length} 字符）` : text
}

/** 组装审查请求的正文：待审调用 + 环境 + 最近用户指令。 */
function buildPayload(agent, exec, cwd) {
  const lines = []
  lines.push('【待审查的工具调用】')
  lines.push(`工具名：${exec.name}`)
  if (exec.parent !== undefined) lines.push('来源：PTC 内层调用（由 run_code 派发）')
  if (typeof exec.schema?.description === 'string' && exec.schema.description.length > 0) {
    lines.push(`工具说明：${exec.schema.description}`)
  }
  lines.push(`参数：\n${stringifyArguments(exec.arguments)}`)
  lines.push('')
  lines.push('【环境】')
  lines.push(`工作目录：${cwd}`)
  const history = recentUserTexts(agent.session, 5)
  if (history.length === 0) {
    lines.push('')
    lines.push('【最近用户指令】')
    lines.push('（本会话没有可读取的用户消息，任何中风险动作都视为未授权）')
  } else {
    lines.push('')
    lines.push('【最近用户指令，按时间先后】')
    history.forEach((text, index) => {
      lines.push(`--- 第 ${index + 1} 条 ---`)
      lines.push(text.length > 1500 ? `${text.slice(0, 1500)}…（截断）` : text)
    })
  }
  return lines.join('\n')
}

/** 从模型输出里挑出最后一个完整的 JSON 对象并解释成判定。 */
function parseDecision(text) {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error('审查输出里没有 JSON 对象')
  const parsed = JSON.parse(text.slice(start, end + 1))
  const risk = parsed?.risk
  const decision = parsed?.decision
  // 只接受策略里声明过的四种组合，其余一律视为“模型没给出有效判定”
  if (decision === 'allow' && (risk === 'low' || risk === 'medium')) return { risk, decision }
  if (decision === 'deny' && (risk === 'medium' || risk === 'high')) {
    return { risk, decision, reason: typeof parsed.reason === 'string' ? parsed.reason : undefined }
  }
  throw new Error(`审查输出不是合法判定：${JSON.stringify(parsed)?.slice(0, 200)}`)
}

/** 把流式分块拼成完整文本。 */
async function collectText(stream) {
  let text = ''
  for await (const chunk of stream) {
    if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
  }
  return text
}

/** 删除类意图的粗筛：命中就不问模型，直接人工。 */
function looksDestructive(exec) {
  if (HANDS_ON_TOOLS.has(exec.name)) return true
  const haystack = stringifyArguments(exec.arguments).toLowerCase()
  return DESTRUCTIVE_PATTERNS.some(pattern => pattern.test(haystack))
}

/** 真正的审查：拿当前会话的模型路由问一次，失败全部向上抛，由调用方降级。 */
async function review(ctx, agent, exec) {
  const session = agent.session
  const header = session.requestHeader()
  const provider = header?.config?.provider
  const model = header?.config?.model
  if (typeof provider !== 'string' || provider.length === 0 || typeof model !== 'string' || model.length === 0) {
    throw new Error('没有可用的模型路由')
  }
  // 工作目录只用于给审查者一个“这个动作发生在哪”的锚点；
  // 拿不到就退回宿主进程的 cwd，宁可少一个上下文，也不要为了它把审批卡住
  let cwd = process.cwd()
  try {
    if (typeof ctx.workingDirectory?.ensure === 'function') {
      cwd = await ctx.workingDirectory.ensure(agent, exec.signal)
    }
  } catch {
    cwd = process.cwd()
  }
  const signal = AbortSignal.any([exec.signal, AbortSignal.timeout(REVIEW_TIMEOUT_MS)])
  const stream = ctx.llm.stream({
    provider,
    model,
    system: POLICY,
    messages: [{ role: 'user', content: [{ type: 'text', text: buildPayload(agent, exec, cwd) }] }],
    temperature: 0,
    sessionId: session.id,
    signal,
  })
  return parseDecision(await collectText(stream))
}

/**
 * 装配入口：挂一条 `tools/pre-execute` 监听。
 * `prepend: true` 保证本监听排在原生审批中间件之前——只有排在前面，
 * 我们返回的 allow 才是“模型替你放行”，否则会先撞上原生询问。
 */
export function apply(ctx) {
  const presets = ctx.permissionPresets

  ctx.on('tools/pre-execute', async (exec, next) => {
    const agent = exec.agent
    // 没有 agent 就没法确定预设与模型路由，交回原生流程
    if (agent === undefined) return next()
    // 只有 assist 档才接管；其它档位保持 DSH 原生行为，一个字节都不改
    if (presets.current(agent.session) !== PRESET) return next()
    // 删除命令与桌面操作：硬走人工
    if (looksDestructive(exec)) return next()
    // 调用方（用户）已经取消了这次执行，直接按取消处理
    if (exec.signal.aborted) return { kind: 'cancel' }

    let verdict
    try {
      verdict = await review(ctx, agent, exec)
    } catch {
      // 模型拒绝不了的东西，人还可以拒绝：任何异常都退回人工确认
      return next()
    }
    if (verdict.decision === 'allow') return { kind: 'allow' }
    // 模型明确拒绝 —— 退回原生 ask，弹给你
    return next()
  }, { prepend: true })
}
