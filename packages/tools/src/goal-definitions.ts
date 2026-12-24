import { z } from 'zod';
import {
  goalTitleLimit,
  TaskConfirmationInputSchema,
  TaskTimeInputSchema,
  type JsonValue,
  type ToolDefinition,
} from '@hi-harness/contracts';

const text = z.string().min(1).regex(/\S/);
const strings = z.array(text);
const taskTime = TaskTimeInputSchema.nullable()
  .optional()
  .describe(
    '警戒线 / 死线。date 必填；time 省略按 15:00；timezone 省略按宿主时区。传 null 表示清除。',
  );
const goalId = text.describe(
  '必填的目标 ID；本层不从 Session 推断。调用方须提供，且必须符合授权范围。',
);
const revision = z
  .int()
  .min(1)
  .max(Number.MAX_SAFE_INTEGER)
  .describe('读取时的 revision；冲突后重新读取，勿用旧序号重试。');
const itemNumbers = z.array(z.int().min(1).max(Number.MAX_SAFE_INTEGER)).min(1);
const distinct = (numbers: readonly number[]) => new Set(numbers).size === numbers.length;
const listEdit = z
  .union([
    z.strictObject({ append: strings.min(1).describe('追加这些新条目。') }),
    z.strictObject({
      replace: z
        .array(z.strictObject({ number: itemNumbers.element, text }))
        .min(1)
        .refine((items) => distinct(items.map((item) => item.number)), '序号不能重复')
        .describe('按序号替换条目，number 不得重复。'),
    }),
    z.strictObject({
      remove: itemNumbers
        .refine(distinct, '序号不能重复')
        .meta({ uniqueItems: true })
        .describe('删除这些序号的条目，无需重发原文。所有序号均指修改前的列表。'),
    }),
  ])
  .describe('append、replace、remove 三选一。序号从 1 开始，基于读取时的列表。');
const pagination = {
  limit: z.int().min(1).max(100).default(20).describe('本页最多返回条数。'),
  cursor: text.optional().describe('上次返回的 nextCursor；继续读取时保持原筛选条件。'),
};
const taskId = text.describe('任务 ID；不是 Goal ID 或会话 ID。');
const dependsOnHint = '前置任务 ID，须属于同一目标且不能成环。前置任务未 done 时本任务不可执行。';
const dependsOn = strings.meta({ uniqueItems: true });
const goalStates = z.enum(['active', 'paused', 'achieved', 'cancelled']);
const nonEmpty = (patch: object) => Object.keys(patch).length > 0;
const progressAttachmentInput = z.union([
  z.strictObject({
    artifactId: text.describe('当前可信来源会话中已注册的产物 ID。'),
  }),
  z.strictObject({
    path: text.max(2000).describe('当前可信工作区内的精确文件路径（绝对路径或相对工作区路径）。'),
    title: text.max(200).optional().describe('可选展示名称，默认使用文件名。'),
  }),
]);

const progressCoverInput = z.union([
  z.strictObject({
    artifactId: text.describe('当前可信来源会话中已注册的本地图片产物 ID。'),
    alt: text.max(200).optional().describe('图片替代文本。'),
  }),
  z.strictObject({
    path: text.max(2000).describe('当前可信工作区内的精确本地图片路径（PNG/JPEG/GIF/WebP）。'),
    alt: text.max(200).optional().describe('图片替代文本。'),
  }),
]);

/** 工具入参的唯一定义：invoke 用它校验并补默认值，对外 JSON Schema 也由它生成。 */
export const goalToolInputs = {
  goals_create: z.strictObject({
    title: text.max(goalTitleLimit).describe('目标名称。'),
    description: text.describe(
      'Write short, clear sentences that make sense without the chat history. State the Goal’s purpose and scope. Name known people, departments, and projects, and say who is responsible for what. For an ongoing role, add the current holder in parentheses if known. Make clear which events belong to this Goal.',
    ),
    kind: z.enum(['outcome', 'ongoing']).describe('outcome 有终点；ongoing 持续关注。'),
    rules: strings
      .optional()
      .describe(
        '用户约束、行动边界与反馈约定；Agent 当前工作判断须明确标注，不冒充用户授权。缺省为空。',
      ),
    doneWhen: strings
      .optional()
      .describe('何时算完成，缺省为空；不是待办清单，不强行为 ongoing 编造终点。'),
    domain: z.string().nullable().optional().describe('可选领域，缺省为空。'),
    homeConversationId: text.describe('必填的默认汇报主聊 ID；外层绑定后传入，本层不推断。'),
  }),
  goals_list: z.strictObject({
    ...pagination,
    filter: z
      .strictObject({
        states: z
          .union([z.literal('all'), z.array(goalStates).min(1)])
          .default(['active'])
          .describe('省略时只列 active；all 包含暂停和终态。'),
      })
      .default({ states: ['active'] }),
  }),
  goals_get: z.strictObject({ goalId }),
  goals_advance: z.strictObject({
    goalId,
    instruction: text.max(32_000).describe('本次交给目标会话执行的明确任务和必要背景。'),
    wake: z
      .enum(['now', 'next'])
      .describe(
        'now：立即唤醒目标会话执行这项任务；next：只同步主聊已经处理的事实，不唤醒，目标会话下一次调用模型时一并带上。',
      ),
  }),
  goals_notify: z.strictObject({
    summary: text
      .max(32_000)
      .describe(
        '交给主聊的有用增量：说明与用户工作的具体关系、实质变化及需要主聊做什么。先核对同一事项最近交付内容和时间，遵守普通通知预算；无关、无增量或可合并的连续更新不逐条发送。文件成果保留名称和完整绝对路径，不发送内部推理。',
      ),
    wake: z
      .enum(['now', 'next'])
      .describe(
        'now：需要主聊本次处理时使用，包括命中逐条提醒约定、约定汇总已到点、用户等待结果或风险影响当前工作。若没有约定稍后汇总，新情况可能改变用户接下来的安排，即使没有硬截止，也优先用 now 交主聊判断。next：仅供主聊下次处理时参考；主聊空闲时不会启动执行，也不会定时唤醒。主聊已运行时按既有追加机制处理。',
      ),
  }),
  goals_edit: z.strictObject({
    goalId,
    expectedRevision: revision,
    patch: z
      .strictObject({
        title: text.max(goalTitleLimit).optional(),
        description: text.optional(),
        domain: z.string().nullable().optional().describe('null 清空领域。'),
        rules: listEdit.optional(),
        doneWhen: listEdit.optional(),
        state: goalStates
          .optional()
          .describe(
            '仅在用户明确要求暂停、恢复或取消，或已有完成依据时设置。paused 可改回 active；achieved、cancelled 不可再改。标记 achieved 前先核实目标验收条件及全部未结束任务，仍有待办、进行中或待确认事项时保持跟进。最后一次任务或目标变更后，用 goals_publish_progress 发布 kind=update 的完成依据，再单独设置 achieved。',
          ),
      })
      .refine(nonEmpty, 'patch 不能为空')
      .meta({ minProperties: 1 }),
  }),
  goals_publish_progress: z.strictObject({
    goalId,
    kind: z
      .enum(['update', 'risk', 'insight'])
      .optional()
      .describe(
        '进展分类，每次决定发布后须主动显式传入（仅兼容旧调用可省略并默认 update）。按读者核心收获选择：update（阶段成果、交付或阻塞解除）、insight（深度洞察、新发现或精选，须说明来源与入选理由）、risk（已阻塞或具体风险，须写明受影响目标和后果）；勿为换图标而改变分类。',
      ),
    emoji: z
      .string()
      .max(32)
      .optional()
      .describe(
        '标题前视觉锚点，每次决定发布后须主动显式传入一个贴合具体主题的单个原生 emoji（risk 显式传 ⚠️），不要机械省略或只用默认图标；勿为换图标改变 kind（仅兼容旧调用省略或非法时按 kind 回退）。',
      ),
    taskId: taskId
      .optional()
      .describe('可选，关联当前目标下的具体任务 ID；仅限同目标已有任务，仍对全目标动态可见。'),
    summary: text
      .max(200)
      .describe(
        '必填，单句只讲一个核心结论（最多 200 字），必须带主语，读者不点开正文也能看懂；操作细节与展开依据下沉到 content 或附件，短消息可只填 summary 而省略 content。不写空洞流程词或无意义工作量统计。',
      ),
    content: z
      .string()
      .max(
        800,
        'content 超过 800 字上限：请提炼正文，将详细长文保存为 Markdown 或静态 HTML 文件并通过 attachments 引用；禁止静默截断或拆条绕限。',
      )
      .optional()
      .describe(
        '可选补充正文（最多 800 字），支持 Markdown。多要点时用短小标题或加粗分组、关键判断与对比数字用 **粗体**、真正须关注的风险或行动单行用 > 引用强调、并列用 - 列表（有序才编号）、一项一意，避免成段堆砌、整段加粗或简单事实强套格式；一句说清或与 summary 重复时不写，长文改存 Markdown 或静态 HTML 文件通过 attachments 引用，禁止截断或拆条绕限。',
      ),
    attachments: z
      .array(progressAttachmentInput)
      .max(8)
      .optional()
      .describe(
        '可选引用附件（最多 8 个），支持当前可信来源会话已注册的 artifactId 或工作区精确文件路径；仅存引用，不额外向对话发卡片。',
      ),
    cover: progressCoverInput
      .optional()
      .describe('可选封面配图，支持当前可信来源会话的已注册图片 artifactId 或工作区精确图片路径。'),
    evidenceRefs: z
      .array(text.max(2000))
      .max(30)
      .optional()
      .describe('用户可打开核对的来源链接或文件路径；引用不等于结论已验证。'),
    dedupeEvidence: z
      .array(z.string().trim().min(1).max(512))
      .min(2)
      .max(4)
      .refine((ids) => new Set(ids).size === ids.length, '证据标识必须各不相同')
      .optional()
      .describe(
        '仅用于当前运行的目标内的记忆洞察。从本轮同一次 memory_search_local 的结果中原样选出 2–4 个：返回了 sourceKey 时必须带上它，其余为支撑结论的候选 memoryId；publishable 为 false 的候选不能使用。宿主只接受本轮发给本目标的标识，生成记忆在发布时仍须是查询时的版本，否则返回 evidence_not_issued。同一组标识重复命中只记录一次，顺序无关。另用 evidenceRefs 提供可核对的来源。不要设置 force。',
      ),
    card: z
      .strictObject({
        title: text.max(200),
        metrics: z
          .array(
            z.strictObject({
              label: text.max(200),
              value: text.max(100),
              target: text.max(200),
              note: text.max(300),
            }),
          )
          .min(1)
          .max(4),
      })
      .optional()
      .describe(
        '仅在有可核对的指标和目标值时提供；单位与口径和来源一致，不推算无依据的数值。普通文字结果不提供。',
      ),
    force: z
      .boolean()
      .optional()
      .describe(
        '默认不传。仅在本窗口配额已用完、又出现真正重大的问题时设为 true，例如线上事故、严重影响目标的阻塞或必须纠正的错误结论；普通进展、风险提示和补充说明一律不用。',
      ),
  }),
  goals_list_progress: z.strictObject({
    goalId,
    progressId: text
      .max(128)
      .optional()
      .describe('按 progressId 精确回查本目标下的单条进展（含类型、任务与附件元信息）。'),
    ...pagination,
  }),
  tasks_create: z
    .strictObject({
      worker: z
        .enum(['human', 'agent'])
        .describe(
          '必填。human：不可替代或用户明确保留的具体动作，说明需要本人做什么并提供可处理材料。agent：目标与授权内可代办的跨轮交付，应自主推进；业务归用户、被 @、工作复杂或工具暂不可用不使整项成为 human。Agent 工作中的方向、方案、授权与验收节点用原 agent Task 的 confirmation，不另建 human Task；需要用户知情不等于需要用户行动。',
        ),
      title: text.describe('任务的具体动作与对象，不写当前进度。'),
      description: text.describe(
        '任务定义、范围、预期交付及当前有效业务节点；保留必要来源和 Markdown 操作入口，可更新合批范围与每单办理事实，不追加执行流水或汇报历史。',
      ),
      doneWhen: strings
        .optional()
        .describe(
          '可核实的任务验收条件，不写当前进度；人类事项的提醒、已读或周期结束不代表完成；可以为空。',
        ),
      dependsOn: dependsOn
        .optional()
        .describe(`${dependsOnHint}只有归属目标的任务可以有前置任务。`),
      checkAt: taskTime.describe(
        '警戒或复核时机；无明确截止也安排保守的未来暂定复核，不冒充完成承诺。到点宿主投给归属会话核实，不自动执行业务。',
      ),
      dueAt: taskTime.describe(
        '硬截止：仅填写来源或用户已明确的最晚完成时间；未明确用 null，不以默认复核日期冒充截止。',
      ),
    })
    .describe('创建 worker=human 的 Task 前，确认用户明确同意把该事项加入待办。'),
  tasks_get: z.strictObject({ taskId }),
  tasks_list: z.strictObject({
    scope: z
      .enum(['current', 'all'])
      .default('current')
      .describe('current：只列当前目标或当前会话的任务；all：列出当前主体的全部任务，跨归属只读。'),
    worker: z.enum(['human', 'agent']).optional().describe('只列由该方驱动的任务。'),
    state: z
      .enum(['open', 'in_progress', 'awaiting_confirmation', 'done', 'closed'])
      .optional()
      .describe('只列该状态的任务。'),
    ...pagination,
  }),
  tasks_edit: z
    .strictObject({
      taskId,
      expectedRevision: revision,
      patch: z
        .strictObject({
          worker: z
            .enum(['human', 'agent'])
            .optional()
            .describe(
              '按实际推进责任调整；human 仅限不可替代或用户明确保留的具体动作，不将整个调查或交付因业务归用户就转给人，必要确认节点使用原 agent Task.confirmation 显式呈现。',
            ),
          title: text.optional().describe('任务的具体动作与对象，不写当前进度。'),
          description: text
            .optional()
            .describe(
              '维护定义、当前有效业务节点、相容批次范围、每单办理事实与必要 Markdown 入口，不追加执行流水或汇报历史。因外部材料待核实时，首行写明线索及所等原文，核实后用结果替换该行。仅当 worker=agent 且当前状态为 open 或 in_progress 时，才为此将 state 设为 in_progress；人工任务和 awaiting_confirmation 任务只更新描述，省略 state。',
            ),
          doneWhen: listEdit.optional().describe('修改可核实的验收条件，不用于记录进度。'),
          dependsOn: dependsOn.optional().describe(`整体替换前置任务列表。${dependsOnHint}`),
          checkAt: taskTime,
          dueAt: taskTime,
          confirmation: TaskConfirmationInputSchema.optional().describe(
            '在原 agent Task 提交确认材料并进入待确认；不新建 human Task。回答由用户界面提交后自动接续，模型不可代答或自行解除待确认。',
          ),
          state: z
            .enum(['open', 'in_progress', 'awaiting_confirmation', 'done', 'closed'])
            .optional()
            .describe(
              'done 表示该 Task 已完成。仅当 Task 的 worker=human 时，标记 done 前须取得用户对该事项的明确完成确认。若原任务在等原文，重读同一条通知预览不能作为核实依据。仅在误标完成时重新打开。',
            ),
        })
        .refine(nonEmpty, 'patch 不能为空')
        .meta({ minProperties: 1 }),
    })
    .describe(
      '将 worker 从 agent 改为 human，或变更现有 worker=human 的 Task 的状态、负责人或核心要求前，确认用户明确同意。只整理 description 的措辞、结构或排版且保留原意时，可直接编辑。',
    ),
  tasks_delete: z
    .strictObject({ taskId, expectedRevision: revision })
    .describe('删除本人负责的任务须先取得用户对删除该任务的明确同意。'),
} as const;

export type GoalToolName = keyof typeof goalToolInputs;
export type GoalToolInput<Name extends GoalToolName> = z.output<(typeof goalToolInputs)[Name]>;

const goalConversationIds =
  '返回的 homeConversationId、goalSessionId 是 hi harness 业务会话标识，不是 原生执行器的 sessionKey；不得传给 sessions_history 或 sessions_send。原生会话键只取自原生会话发现工具或可信原生运行时。hi harness 跨会话协作使用 goals_advance / goals_notify。';

const descriptions: Record<GoalToolName, string> = {
  goals_create:
    '创建前查看已有 Goal、读取相关 Skill；同职责的 Goal 优先复用。用户明确委托持续跟进可定位的项目或事项，或委托需要跨轮推进的有限交付时，形成有限职责后调用；自然托付不需再确认是否创建或填写完整流程。只有实质影响方向、权限或承诺的缺口才问；探索点子、展示或预选不等于委托。创建即 active，不自动执行；有当前工作时由主聊 goals_advance 交接推进，后续补充用 goals_edit。创建后根据 defaultSchedules 回执简要告知用户已安排的维护时段和时区；默认巡检和复盘保持维护职责，业务检查复用同用途业务计划或另建，并对齐实际规则。' +
    goalConversationIds,
  goals_list:
    '分页读取目标概览。默认只列仍在关注的目标；nextCursor 存在表示未读完。' + goalConversationIds,
  goals_get:
    '读取完整目标定义及 revision。rules 和 doneWhen 按返回顺序从 1 编号。' + goalConversationIds,
  goals_advance:
    '主聊把归属某个目标的事交给目标会话：活动 loop 接收追加；空闲时 wake=now 入队执行，wake=next 只保存已处理事实。不等待执行完成，原生接纳不代表模型已消费。',
  goals_notify:
    '将当前 Goal 与用户有关的有用结果或待决事项交付主聊，来源和目的地由宿主绑定；告警、恢复消息或已记 Progress 不自动满足通知条件。summary 只交代新增、更正或待决事项，完整汇总按用户要求。wake 只控制主聊调度，不命令主聊 request_output；主聊独立判断是否告知用户。成功回执仅表示已交付或排队，不等于已处理、已读或答复。',
  goals_edit: `只修改 patch 中提供的字段；不记录进展。数组每次只做一种操作。${goalConversationIds}`,
  goals_publish_progress:
    '向用户发布面向异步阅读的进展，进入「动态」。对照最近已发布进展（不含 legacy，必要时按 progressId 回查），仅在有实质新结果、有价值发现、风险或待决事项时调用；时间经过、定时触发或例行检查完成不构成发布理由，无实质增量可静默。查询失败不等于无变化，排查写 note/；直接提问在原会话答复。每次决定发布后须主动显式传入 kind（update/insight/risk）与贴合具体主题的单个原生 emoji（risk 显式传 ⚠️，勿为换图标改变分类）。summary 为可独立读懂的单句核心结论（≤200 字），一句说清可省略 content；新发 content 最多 800 字，长文存为 Markdown 或静态 HTML 文件经 attachments 引用，禁止截断或拆条绕限，配图经 cover 或正文工作区图片引用，不额外发对话产物卡。每个目标每 3 小时（北京时间固定窗口）最多 2 次，超出拒绝且不写入；仅重大问题用 force。不通知主聊，紧急事项另用 goals_notify。已发布不可修改或删除。',
  goals_list_progress:
    '按时间倒序分页查看目标历史进展，或传 progressId 按 ID 精确回查本目标单条进展（含类型、任务与附件元信息）；legacy 为 true 的是迁移前的旧记录，只读。nextCursor 存在表示未读完。',
  tasks_create:
    '创建轻量待办，初始 open；不创建 Session、不自动执行。沿用已授权范围与明确责任，超范围、责任不清或新增用户承诺先对齐；用户请求创建须反馈实际结果、分工和时间。按实体参考核对 worker、去重批次及暂定复核；归属由宿主绑定。checkAt/dueAt 到点投给归属会话，不自动完成、延期或建下一周期；周期节奏用 Schedule。',
  tasks_get: '读取任务详情和 revision。',
  tasks_list:
    '分页列出待办，含 done。默认只列当前目标或当前会话；scope=all 列全部，跨归属只读。排序为未完成优先、人类驱动优先、新建优先。open 且 blockedBy 为空表示无未完成前置任务；human 不构成替用户完成关键动作的授权。不包含执行流水。',
  tasks_edit:
    '修改内容、实际推进责任、依赖、时间或状态；只能改当前归属的任务。真实增量维护对应字段，实际完成才 done，Task 完成不自动完成 Goal。时间变化可重新触发提醒；复核未完成时合理更新 checkAt，不擅改硬 dueAt，也不把旧项覆盖成下一周期。',
  tasks_delete: '删除不再需要的任务，同时从其他任务的前置任务中移除它。',
};

export const goalToolDefinitions: readonly ToolDefinition[] = Object.entries(goalToolInputs).map(
  ([name, schema]) => {
    const { $schema: _schema, ...inputSchema } = z.toJSONSchema(schema, { io: 'input' });
    return {
      name,
      description: descriptions[name as GoalToolName],
      inputSchema: inputSchema as JsonValue,
    };
  },
);
