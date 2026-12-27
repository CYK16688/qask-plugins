import { createComparisonTools } from '../../workbench-core/src/comparison-tools.js'
import type { ComparisonSettings } from '../../workbench-core/src/comparison-types.js'
import { ComparisonError, type ComparisonService } from './comparison.js'
import { isNativeSubagent } from './comparison-native.js'
import { optionalDshService } from './optional-host-service.js'

interface ToolActivationContext {
  agent: any
  signal: AbortSignal
}

async function resolvePreset(service: ComparisonService, args: unknown): Promise<unknown> {
  const input = args as Record<string, unknown> | null
  if (input?.presetName === undefined) return args
  if (typeof input.presetName !== 'string' || !input.presetName.trim() || input.presetId !== undefined) {
    throw new ComparisonError('bad-request', '请提供一个预设名称或一个预设 ID。')
  }
  const name = input.presetName.trim()
  const matches = (await service.settings()).presets.filter(preset => preset.name === name)
  if (matches.length !== 1) {
    throw new ComparisonError('needs-configuration', matches.length
      ? '有多个同名预设，请在「请外援」中选择。' : '找不到指定的预设，请核对名称。')
  }
  return { ...input, presetId: matches[0].id }
}

const launchIntent = ['requested-review', 'requested-work', 'initiative-review', 'initiative-work'] as const

function launchPolicy(automatic: ComparisonSettings['automatic']): string {
  if (automatic === 'manual') return '当前仅手动，禁止调用 start_comparison。'
  const timing = [
    '从当前对话提炼外援任务，自己写清目标、证据、限制和独立验证点。不要让用户填写任务书或重复已知信息。',
    '用户明确要求只开工作台时直接传空任务。',
    '数量按用户要求或自行决定。用户要求先问数量或确实缺少关键决策时，只用普通聊天文字问缺失的一点，等回复。请外援不使用 ask_user_question 或其他提问面板。',
    '条件具备就直接调用 start_comparison，无需先查文件或跑命令。登记后简短告知用户并结束本轮。',
  ].join('')
  const permission = automatic === 'proactive'
    ? '允许主动发起。根据任务复杂度、独立验证的价值、并行分工的收益和调用成本，自行决定是否请外援。用户拒绝外援时不调用。简单任务直接完成。已有证据支持相互冲突的结论且需要独立复核时，优先用 start_comparison（initiative-review）让另一窗口独立分析现有证据和验证方法，无需先在本地复现。自主并行实施用 initiative-work。无需预设，未设置时沿用主线模型。'
    : '仅按明确要求发起。'
  return permission + timing
}

function launchGuidance(): string {
  return [
    '请外援。根据任务自行判断是否需要独立复核、比较不同方案或并行实施。用户明确要求时直接发起。主线保留在第一窗。',
    '遵守当前外援权限，根据任务和成本决定窗口数量。',
    '按当前用户的真实意图和最新限制判断。禁止外援、要求自己回答、翻译或引用指令、询问是否需要外援、同一会话列多个方案时不要调用。已有外援处理同一任务时用 get_comparison 查看进度，避免重复发起。',
    '只分析或评审选 review。仅用户授权实施才选 work。不要自行提交未提交改动。遇到未提交改动，用户明确同意提交全部时才传 dirty: "commit"，明确同意只看当前提交时传 dirty: "head"。不传 dirty 时工具会返回可行动的报错。',
    '成功登记后结束本回合，等待主线完成，不轮询。',
  ].join(' ')
}

export function registerComparisonTools(scope: any, service: ComparisonService): void {
  const tools = optionalDshService(scope, 'tools')
  if (!tools?.register) return
  service.native.activateTools(scope)
  const [start, read] = createComparisonTools(service)

  async function available(context: ToolActivationContext, startTool: boolean): Promise<boolean> {
    const { agent, signal } = context
    const sessionId = agent?.session?.header?.id
    if (!sessionId || signal.aborted) return false
    try {
      if (isNativeSubagent(agent)) return false
      const access = await service.store.readToolAccess()
      if (signal.aborted || access.restrictedSessions.has(sessionId)) return false
      if (!startTool) return access.resultSessions.has(sessionId)
      return access.automatic !== 'manual'
    } catch {
      return false
    }
  }

  // rc.3 snapshots tool definitions before prompt assembly. Resolve policy per
  // agent here, independently of whether this host supports register(..., {when}).
  scope.on?.('system-prompt/assemble', async (_assembly: unknown, context: ToolActivationContext, next: () => Promise<any>) => {
    const assembly = await next()
    const id = context.agent?.session?.header?.id
    if (!id || context.signal?.aborted) return assembly
    const access = await service.store.readToolAccess().catch(() => undefined)
    const restricted = !access || isNativeSubagent(context.agent) || access.restrictedSessions.has(id)
    const policy = launchPolicy(restricted ? 'manual' : service.agentLaunchMode(access.automatic))
    return {...assembly, contexts: [...assembly.contexts, {
      name: 'qask:launch-policy', interpolate: false, text: '请外援发起权限：' + policy,
    }]}
  })

  const execution = (exec: any) => ({
    sessionId: exec.agent?.session?.header?.id,
    events: exec.agent?.session?.snapshotEvents?.() ?? [],
    isSubagent: isNativeSubagent(exec.agent), callId: exec.callId, signal: exec.signal,
  })
  tools.register({
    ...start,
    description: launchGuidance(),
    parameters: { ...start.parameters, required: ['question', 'intent'], properties: { ...start.parameters.properties,
      intent: {type: 'string', enum: launchIntent,
        description: '按谁决定使用外援填写。用户明确指定请其他模型参与才用 requested。由你决定是否借助其他模型时用 initiative，即使用户要求必须完成验证。review 仅分析，work 需要动手实施。'},
      question: {type: 'string', description: '由你根据已有对话编写给各窗口的任务，包含目标、关键证据、已排除的路线、限制和独立验证点。不要索要用户重述、编造事实或带入私密信息。仅用户要求空开工作台时传空字符串。'},
      windowCount: {...start.parameters.properties.windowCount,
        description: '总窗口数，包含主线。开三个窗口填 3，另请两个模型同时回答填 3。按用户指定数量或自行决定填写。沿用指定预设的完整组合时可省略。'},
      presetName: {type: 'string', description: '用户指定的预设名称。省略时使用默认预设，无预设时沿用主线模型。'},
      presetId: {type: 'string', description: '已知的预设 ID。'},
    }},
    execute: (args: unknown, exec: any) => service.store.data.run(async () => {
      const context = execution(exec)
      context.signal?.throwIfAborted()
      if (context.isSubagent) throw new ComparisonError('forbidden', '请由主会话根据用户请求发起方案对比。')
      const access = await service.store.readToolAccess()
      if (access.automatic === 'manual') throw new ComparisonError('disabled', '自动调用已关闭，请使用手动方案对比入口。')
      if (access.restrictedSessions.has(context.sessionId)) {
        throw new ComparisonError('recursive-comparison', '比较中的候选窗口不能再次自动创建候选。')
      }
      const intent = (args as {intent?: string} | null)?.intent
      if (!intent || !launchIntent.some(value => value === intent)) {
        throw new ComparisonError('bad-request', '请说明外援由谁发起，以及是否需要实施。')
      }
      const task = (args as {question?: unknown}).question
      if (intent.startsWith('initiative-') && (typeof task !== 'string' || !task.trim())) {
        throw new ComparisonError('bad-request', '主动请外援需要具体任务。请从对话中自行提炼，尚不明确时继续在主线分析。')
      }
      return start.execute(await resolvePreset(service, args), {...context,
        initiative: intent.startsWith('initiative-'), reviewOnly: intent.endsWith('-review')})
    }),
  }, {when: (context: ToolActivationContext) => available(context, true)})
  tools.register({
    ...read,
    execute: (args: unknown, exec: any) => service.store.data.run(() => read.execute(args, execution(exec))),
  }, {when: (context: ToolActivationContext) => available(context, false)})
}
