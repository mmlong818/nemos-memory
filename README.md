# Nemos Memory

[English](README.en.md)

**一个本机优先、证据可追溯、能够理解事实变化的 AI 长期记忆引擎。**

Nemos Memory 面向 AI 助理、Agent、陪伴应用和个人知识工具。它不只是保存聊天片段，而是把原始输入、派生记忆、当前事实、历史版本、时间关系和来源链组织成一套可持续维护的记忆系统。

项目以嵌入式 TypeScript SDK 交付，默认数据存储为本机 SQLite。应用可以直接接入，不需要另行部署向量数据库或记忆服务器。

> 当前本地源码版本：`0.7.5-alpha.38`，尚未发布。核心写入、事实更新、召回、纠正、失效和导出链路已经可用；API 在正式版前仍可能调整。下述实验功能默认关闭，不改变正式召回、时间答案或有界 `event_count`。该包保持 `private`。

长内容分块抽取的 `features.extractionConcurrency` 默认值为 `3`。使用自定义模型函数时，该函数需要支持并发调用；如果函数内部使用共享可变状态，请将 `extractionConcurrency` 设为 `1`，恢复串行抽取。

### 真实世界事件 shadow（实验性）

默认配置等价于 `features.realWorldEvents.mode: "off"`：SDK 不写入事件观测或投影，旧的五层记忆与 reader 行为保持不变。显式启用 `shadow` 后，SDK 在原有写入成功后旁路记录来源观测。alpha.30 默认使用本地抽取器：保留受控的中英文事件候选，并补充原文可定位的主体、谓词、对象、数量和日期表达，不额外请求模型：

```typescript
const nemos = new Nemos({
  // 其余 storage、llm 和 embedding 配置不变
  features: {
    realWorldEvents: {
      mode: "shadow",
      resolverVersion: "identity-shadow-v2",
    },
  },
});
```

LLM 抽取必须显式启用；省略 `provider` 时复用 SDK 已配置的 LLM，也可以传入隔离的 provider：

```typescript
features: {
  realWorldEvents: {
    mode: "shadow",
    semanticExtraction: { mode: "llm" },
  },
}
```

模型输出按不可信输入处理。每个 evidence 必须精确对应 archival 原文中的唯一子串或匹配指定起止位置；主体、对象、谓词、数量和 `time_text` 也必须由该 evidence 直接支持。模型不能注入原文没有的日期；today/yesterday 及对应中文相对日期只按 memory 的 `event_at` 或 `valid_at` 锚定，绝不使用 `created_at` 充当事件时间。模型失败会保留本地受控候选并写入诊断，但启用 LLM 会让 shadow 写入等待 provider，宿主仍需自行约束超时、成本和数据发送策略。

**时间与身份门控（alpha.38）。** 启用事件 shadow 后，新来源使用 `temporal-v1`：区分已证动作和时间是否可解析。同一动作分句内有原文依据但时间无法解析或仍有歧义时，保留已证动作、时间记为未知；不借用另一动作的日期，也不把改期目标当作改期发生时间。条件和不确定陈述不成为完成事实。已发布的 `overlap-v2` 来源仍走原重放规则，不迁移旧投影。额外的 `semanticIdentity` 门控默认关闭：`{ mode: "diagnostic" }` 只记录本地门控理由；`{ mode: "llm" }` 还需要显式启用 LLM 抽取，且只对合资格、仍待核实的候选对进行有预算的复核（每次写入默认 1 对，上限 4 对）。共享主体、谓词或同一来源本身不证明是同一事件；复核不绕过权限或硬冲突，也不自动归并。

**可选：事实状态三方裁决（alpha.38）。** 在 `new Nemos()` 的 `features.realWorldEvents.semanticExtraction.stateReview` 显式启用。它只在 `shadow`、LLM 抽取已开启、且模型提议与原文状态冲突时复核；不改变原抽取请求。省略或设为 `{ mode: "off" }` 时没有追加调用。

```typescript
const nemos = new Nemos({
  storage: { type: "memory" },
  llm: { provider: "custom", name: "fixture", chat: mockExtractionProvider.chat },
  features: {
    realWorldEvents: {
      mode: "shadow",
      semanticExtraction: {
        mode: "llm",
        provider: mockExtractionProvider,
        stateReview: { mode: "llm", provider: mockReviewProvider, timeoutMs: 300 },
      },
    },
  },
});
await nemos.forUser("reader").ingest("At noon, Mira did not polish brass.", { skipAnalysis: true });
const { semantic_extractions } = nemos.realWorldEventShadow().diagnose(access);
```

离线评测可让抽取 mock 提议 `completed`，让复核 mock 返回 `{"state":"negated","cue":"did not"}`。按 `fragment` 检查 `state_source_*`、`state_proposal_*`、`state_review_*`，再与省略 `stateReview` 的对照比较；`access` 必须由宿主可信授权层构造。也可用 `mode: "llm"` 省略复核 provider（单独请求复用抽取 provider），或用 `{ mode: "custom", review, timeoutMs }` 注册 `ShadowStateReviewer`。每来源最多复核两次，默认每次 600 ms、上限 2 秒。复核只能确认原文证据；无法确认就不投影争议候选。敏感原文仍受抽取的 `allowSensitive` 控制，旧格式重放不启用该复核，正常召回不变。

shadow 数据存放在与五层记忆分离的 `real_world_*` 存储中。alpha.30 可为候选写入 `RealWorldEvent` 投影、revision、observation membership、抽取诊断及同分区身份评估；身份评估只给出 `same`、`possible` 或 `distinct` 诊断，不会自动归并事件。第一人称只解析为当前 user；其他命名实体保持 provisional，模糊代词保持 ambiguous。实体 ID 按 tenant、user、scope 和 visibility partition 隔离。记录保存来源片段位置和结构化元数据，不复制 memory 正文，也不宣称投影是已验证的客观事实。遗忘或后续失效的已观测来源会被逻辑撤回，并关闭相应 active membership。

`nemos.realWorldEventShadow()` 仅在 `mode: "shadow"` 下可用，返回隔离的实验性审计面：`diagnose(access)` 查看当前分区快照；`merge(access, ids, options)`、`split(access, id, groups, options)` 和 `revert(access, operationId, options)` 使用幂等键、预期 revision、操作清单与存储事务执行显式可逆变更。例如：

```typescript
const events = nemos.realWorldEventShadow();
const snapshot = events.diagnose(access); // access 必须来自宿主可信授权层

const operation = events.merge(access, [leftId, rightId], {
  idempotencyKey: "review-merge-001",
  reason: "人工确认两个候选描述同一次事项",
  expectedRevisions: { [leftId]: 1, [rightId]: 1 },
});

events.revert(access, operation.id, {
  idempotencyKey: "review-revert-001",
  reason: "复核后撤销归并",
  expectedRevisions: currentRevisions,
});
```

`access` 以及低层 `extractSemanticEventCandidates(memory, { tenantId, userId })` 的 namespace context 必须由宿主从可信认证状态构造，不能把客户端自报的 tenant、user、scope 或 visibility 当作权限票据。当前本地规则与结构化模型通道都不是通用事件理解器：共指、复杂时区、跨句事件、自动 merge、完整删除闭包、关系投影、重放、统计、生产 reader、多实例并发和故障注入验收仍未完成。

`mode: "read"` 仍只是保留值，不开放读取能力。内部表、投影格式、抽取与审计 API 均可能变化，应用应保持默认 `off`，或仅将 `shadow` 用于受控检查。

### 关键证据 shadow（实验性）

默认关闭。创建 SDK 时设置 `features.keyEvidenceShadow: { enabled: true }`，用同一个 `UserMemory` 先调用 `recall()`，再把返回的原始 `packet` 交给 `user.recallKeyEvidenceShadow(packet)`。该方法只查看本次召回已经授权的原文来源，并在读取时重新校验可见性和撤回状态；不改变召回结果或排序，也不请求模型。

- **默认（`strategy: "legacy"`）：** `recallKeyEvidenceShadow(packet)` 沿用 alpha.37 的前缀扫描、候选选择、排序与输出字段（`status`、`intent`、`evidence`、`coverage`、`budget`）。旧版 `covered` 只表示选中的引文符合当时的词面和信号门槛，并不代表答案或事实已得到语义确认。
- **显式 `strategy: "enhanced"`：** 调用 `user.recallKeyEvidenceShadow(packet, { strategy: "enhanced" })` 才会开启分窗扫描、弱线索、更新标注和诊断。每次调用只执行所选策略，不会自动切换策略重扫，也不增加该策略的预算。
- `evidence` 是满足证据门槛的原文；`weakEvidence` 是 `confidence: "low"` 的线索，带原文、来源和半开 UTF-16 偏移。弱线索可来自词面与值信号、同段相邻句，或仍通过当前安全门的兼容词法匹配。它只使用确定证据用完后的预算，不计入 `coverage.matched`；只有弱线索时为 `partial`，不是 `covered`。
- 知识更新只作为证据标注返回。显式更新查询有足够的同主体、同字段、同计量口径前后值时，可在 `update.transitions` 中查看原文；不足或冲突时不要推断新值。弱线索不产生更新，任何结果都不会写回记忆或改写已有事实。

## 为什么需要 Nemos Memory

普通的向量检索擅长找“相似内容”，但长期记忆还必须回答另外几类问题：

- 用户现在住在哪里，而不是曾经住在哪里？
- 一条结论来自哪句话，是否还能回到原始证据？
- 新旧说法冲突时，应该更新、保留历史，还是等待确认？
- 玩笑、引用、角色扮演和第三方信息会不会被误记成用户事实？
- 不同用户、角色和使用场景之间是否真正隔离？
- 用户纠正或删除后，依赖旧事实的记忆如何同步处理？

Nemos Memory 围绕这些问题设计。它把“发生过的内容”和“系统当前相信的事实”分开保存，并让每次召回都保留来源、时间和命中理由。

## 核心能力

| 能力 | Nemos Memory 的处理方式 |
|---|---|
| 五层记忆 | 分为原始档案、事件、通用知识、个人事实和做事方法 |
| 证据与结论分离 | 原始输入不可变保存，派生记忆可追溯到来源事件 |
| 事实演化 | 使用稳定的 `claim_key`、有效时间和事件顺序维护当前值与历史值 |
| 冲突与纠正 | 支持确认、取代、争议、人工纠正、显式失效和身份合并/拆分 |
| 可控召回 | 组合结构化事实、全文、向量、实体、时间和证据回退通道 |
| 长期保留 | 持久化显著性、证据数量和覆盖状态，降低陈旧琐事的召回概率 |
| 命名空间与敏感性 | 提供 `tenantId`、`userId` 命名空间以及 scope、敏感级别过滤；宿主应用负责认证和授权 |
| 本机部署 | 默认使用 SQLite；向量能力可选，不依赖常驻服务 |
| 可解释性 | 返回来源、召回理由和轨迹，可检查候选、过滤与排序过程 |
| 数据控制 | 支持纠正、失效、删除非原始派生记忆，以及 JSON-LD / Markdown 导出 |

## 工作方式

```text
用户输入
   ↓
原始证据归档（不可变）
   ↓
抽取 → 规范化 → 事实对账 → 来源关联
   ↓
五层记忆 + 事实版本 + 时间与来源
   ↓
查询规划 → 多通道召回 → 边界过滤 → 排序与解释
```

同一事实的新值不会抹掉旧记录。Nemos Memory 会保留它的历史版本，并在默认查询中只返回当前有效值。即使较早事件的异步抽取较晚完成，也不能覆盖时间上更新的事实。

## 正式评测

`0.7.5-alpha.17` 完成了全量 500 题、五产品同条件 LongMemEval 对比。五个系统均完成 500 题，生成和裁判错误均为 0；Nemos Memory 以 **89.8%** 的总准确率排名第一。该结果属于 alpha.17 的历史评测运行；当前 `0.7.5-alpha.30` 本地源码尚未按同一付费协议重跑，不应把旧成绩重标为当前源码结果。

| 产品 | 总准确率 | 六类任务平均 | 拒答准确率 | 端到端耗时 P50 |
|---|---:|---:|---:|---:|
| **Nemos Memory** | **89.8%** | **91.2%** | **96.7%** | 94.6 s |
| Hindsight | 79.2% | 78.0% | 96.7% | 29.6 s |
| Mem0 OSS | 74.6% | 80.8% | 93.3% | 36.8 s |
| Graphiti OSS | 60.0% | 63.5% | 96.7% | 74.1 s |
| LangMem | 52.0% | 56.4% | 93.3% | 18.9 s |

| Nemos Memory 任务类型 | 准确率 |
|---|---:|
| 单轮用户事实 | 97.1% |
| 单轮偏好 | 90.0% |
| 单轮助手陈述 | 96.4% |
| 多轮综合 | 82.7% |
| 时间推理 | 88.7% |
| 知识更新 | 92.3% |

评测使用 LongMemEval `oracle` 数据变体、Top-20 召回、统一外部回答模型 `gpt-5.6-terra` 和官方裁判模型 `gpt-4o-2024-08-06`。赛道只比较记忆事实，不使用产品自带 Agent 的回答能力，因此结果衡量的是记忆写入、召回和事实使用链路，而不是整个应用的综合智能。

Nemos Memory 的 469 个可追溯题目全部命中至少一个答案来源，全部来源命中率为 94.9%；独立搜索阶段延迟为 P50 378 ms、P95 640 ms。当前最明显的工程短板是端到端写入与生成耗时，准确率领先不代表完整产品体验已经领先。

这不是对公开 LongMemEval 排行榜的直接对照：`oracle` 数据变体和统一外部回答模型构成了独立赛道。上表中的 [Mem0](https://github.com/mem0ai/mem0)、[LangMem](https://github.com/langchain-ai/langmem)、[Graphiti](https://github.com/getzep/graphiti) 和 [Hindsight](https://github.com/vectorize-io/hindsight) 均在本次相同数据、模型、参数和裁判协议下重新运行，结果只适用于该可复现协议。

## 安装

需要 Node.js 20 或更高版本。当前版本从源码接入：

```powershell
git clone https://github.com/mmlong818/nemos-memory.git
cd nemos-memory
npm install
npm run build
```

以上默认构建当前 `main` 源码。只有需要复现既有发布快照时，才在安装依赖前执行 `git checkout <对应 tag>`。

`package.json` 当前为 `private: true`，因此不要运行 `npm install @nemos/sdk`。完成上述构建后，可在另一个 TypeScript 项目中从本地仓库根目录安装。将占位符替换为包含 `package.json` 的 `nemos-memory` 仓库绝对路径，并保留引号：

```powershell
npm install "<nemos-memory仓库根目录>"
```

安装后的包名仍为 `@nemos/sdk`，运行时入口和类型入口分别来自 `dist/index.js` 与 `dist/index.d.ts`。

## 快速开始

```typescript
import { Nemos } from "@nemos/sdk";

const nemos = new Nemos({
  storage: { type: "sqlite", path: "./nemos.db" },
  llm: {
    provider: "zhipu",
    apiKey: process.env.ZHIPU_API_KEY!,
  },
  embedding: {
    provider: "zhipu",
    apiKey: process.env.ZHIPU_API_KEY!,
  },
});

const memory = nemos.forUser("user-001");

await memory.ingest("我最近搬到了福州，并开始骑车通勤。", {
  scenario: "chat",
  contentDate: "2026-07-25",
});

const packet = await memory.recall("我现在住在哪里？");
for (const item of packet.items) {
  console.log(item.memory.content, item.reasons);
}

await nemos.close();
```

省略 `llm.model` 时，Anthropic、OpenAI 和智谱分别使用 `claude-fable-5-2`、`gpt-6.3-astra` 和 `glm-5.4`。升级前请核对费用和数据保留要求。Anthropic 的 [Fable 5.2 要求保留请求数据 30 天](https://platform.claude.com/docs/en/models/fable-5-2/overview)。可用 `llm.model` 固定其他型号，也可使用自定义 Provider。

Embedding 可选。未配置时仍可使用结构化、全文和时间检索。全文检索对中日文做了分词（Node 内置 `Intl.Segmenter`，无额外依赖），搜「验收」能命中「交付验收标准」。旧库首次打开时会自动重建一次 FTS 索引。

### 结构化召回结果

当查询明确询问推荐、意向、计划、完成、取消、否定等事实状态，最早、最晚、顺序、时间跨度等时间关系，或受支持动作/事件发生了多少次时，`recall()` 会在普通证据包之外提供可选的本地结构化解释：

```typescript
const packet = await memory.recall("Orion 项目从启动到发布相隔多久？", {
  maxResults: 8,
  maxTokens: 1800,
});

console.log(packet.query_plan.requested_fact_state); // 仅在识别到明确状态请求时存在
console.log(packet.query_plan.temporal_relation);    // "span"
console.log(packet.items[0]?.interpretation);        // 证据状态及可用的事件时间
console.log(packet.temporal_answer);                 // exact、partial 或 ambiguous

const countPacket = await memory.recall("我参加了多少次 Atlas 工作坊？", {
  maxResults: 8,
  maxTokens: 1800,
});

console.log(countPacket.query_plan.event_count_requested); // true
console.log(countPacket.event_count);                       // exact、lower_bound 或 ambiguous
```

这些字段是对**本次已召回证据**的确定性本地解释，不是对外部事实的核验，也不是独立于证据包的最终自然语言答案。状态识别目前依赖有限的中英文显式表达；`requested_fact_state` 表示问题所问状态，`interpretation.evidence_state` 表示单条证据实际表达的状态，两者不能混为一谈。时间解释优先使用记忆自身一致的 `event_at`，或可追溯来源事件的一致 `event_at`；消息写入时间、模糊月份、冲突日期和缺失日期不会被包装成精确事件时间。

`temporal_answer.certainty` 只描述返回包内证据是否足以支持该结构化操作。相关记忆未被检索到、被权限或敏感性规则过滤、被 `maxResults` / `maxTokens` 截断、端点名称无法唯一绑定、同一时间存在多个独立事件，或来源日期互相冲突时，结果可能为 `partial` 或 `ambiguous`，并省略 `selected_memory_id`、`start`、`end` 或 `span_days`。调用方应先检查 `certainty`，再使用这些可选字段；需要完整审计时同时检查 `items`、`query_plan` 和 `explainRecall()`。`getRelevantContext()` 继续输出原始或查询投影后的证据文本，不把结构化解释写回记忆内容。

`event_count` 只统计本次有界召回中与查询主体、动作和事实状态相符的证据组，不是数据库全量计数。同一来源事件的原始证据与派生证据会合为一组；具有不同精确时间或明确次数标记的发生会保持独立，跨来源证据只有在明确表示复述且主体、动作、时间和身份信号充分一致时才会合并。计划、推荐、否定事件以及不匹配的第三方事件不会混入已完成事件计数。

调用方必须先检查 `event_count.certainty`：`exact` 才提供 `value`；结果数、令牌预算或候选通道达到边界时返回 `lower_bound`；时间冲突或事件身份无法确定时返回 `ambiguous`，并可通过 `lower_bound`、`upper_bound` 和 `ambiguity_reasons` 查看保守范围与原因。缺失日期不会仅因证据来自同一对话而被强行归并。对于以代词开头的不完整投影，SDK 只会在当前 tenant/user 内尝试恢复可见、可准入的权威来源上下文，并在 `excerpt_source_memory_id` 中标出来源；恢复后的文本仍受 `maxTokens` 约束，不会写回原始记忆。结构化计数不验证外部事实，也不能证明未召回的事件不存在。

### 归档向量完整性

`checkEmbeddingIntegrity()` 与 `repairEmbeddingIntegrity()` 只检查 `archival` 记录的向量，不扫描或重写派生记忆。检查以当前 embedding provider 的 `modelId` 和维度为准：向量缺失或元数据不匹配会报告为 `degraded`；没有 embedding provider 时报告为 `disabled`。非活动归档可以被报告，但不会被修复。

```typescript
const nemos = new Nemos({
  storage: { type: "sqlite", path: "./nemos.db" },
  llm: llmConfig,
  embedding: embeddingConfig,
  features: {
    integrity: {
      autoRepair: false,
      maxAutoRepairAttempts: 0,
      startupRepairLimit: 25,
      repairLimit: 25,
    },
  },
});

const memory = nemos.forUser(authenticatedUserId);
const report = memory.checkEmbeddingIntegrity({ limit: 25 });
const repaired = await memory.repairEmbeddingIntegrity({ limit: 25 });
```

`memory` 上的方法只作用于当前 tenant/user 命名空间；`nemos` 上的同名方法作用于当前配置的整个 tenant。`checkEmbeddingIntegrity()` 本身只读，但 SDK 默认会在构造时启动有界自动修复；需要保证打开数据库后只检查不修复时，应在构造配置中设置 `features.integrity.autoRepair: false`。`maxAutoRepairAttempts: 0` 也会关闭启动自动重试，但不会禁用显式的 `repairEmbeddingIntegrity()`。

`startupRepairLimit` 和 `repairLimit` 默认都是 25。`limit` 必须是正整数；超过 100 时按 100 执行。有 embedding provider 时，检查会汇总当前命名空间中的全部归档（包括非活动归档），因此 `checked` 可以大于 `limit`；`limit` 只限制返回的缺口详情和本次尝试修复的实际向量缺口数。SQLite 按归档 `created_at`、ID 的稳定顺序处理缺口，内存存储按事件序号、事件 ID 处理；健康旧记录不会占用限额，也不会让后续缺口饿死。没有 provider 时无法判定向量匹配，`limit` 限制报告为 `disabled` 的归档候选数。完整性状态和修复租约以 `tenantId + userId + eventId` 为键；SQLite 持久化租约会阻止并发 SDK 实例重复计算同一缺口。修复候选仅包含活动归档，并且只为缺失或当前 provider 模型/维度不匹配的候选生成向量；修复不重跑 LLM 抽取，也不改写或计入已经匹配的健康向量。`embedding: { provider: "none" }` 时，全文、结构化和时间检索仍可用。

完整性检查和自愈当前只覆盖 `archival`。正常抽取链路会在发布派生记录前完成带检查点的派生向量准备；显式写入的非归档结构化记忆仍沿用既有 best-effort 向量行为，不在本轮扫描与自动修复范围内。

## 多用户接入与数据边界

在多用户平台中，先由宿主应用完成认证和租户授权，再把服务端确认的稳定 `userId` 和 `tenantId` 传给 SDK。不要直接信任客户端提交的这两个标识。`tenantId` 在 `Nemos` 配置中设置，认证后的 `userId` 传给 `forUser()`：

```typescript
const nemos = new Nemos({
  tenantId: authenticatedTenantId,
  storage: { type: "sqlite", path: "./nemos.db" },
  llm: llmConfig,
});

const memory = nemos.forUser(authenticatedUserId);
```

`scope` 用于同一用户命名空间内的检索和业务上下文过滤，例如 `global` 或 `project:maolab`；它不是 ACL，也不能替代平台的鉴权、租户成员校验或资源授权。生产接入应在进入 SDK 前完成这些检查。

`forget(memoryId)` 只删除当前用户命名空间中允许删除的非 `archival` 派生记忆及其相关索引。用于来源追溯的原始 `archival` 证据保持不可变；当前公开 SDK 没有 `burn` 或 `purge` API，因此不要把 `forget()` 描述为物理清除全部用户数据。需要满足整用户删除、介质擦除或法务保留策略时，应由宿主应用另行设计并验证存储生命周期。

## 主要接口

| 接口 | 用途 |
|---|---|
| `ingest(content, options)` | 归档原文并抽取派生记忆 |
| `recall(query, options)` | 返回带来源和命中理由的记忆包 |
| `getRelevantContext(query)` | 生成可直接加入模型提示词的上下文 |
| `write(input)` | 写入显式结构化记忆 |
| `correct(memoryId, correction)` | 纠正事实并传播到依赖记忆 |
| `invalidate(memoryId, reason)` | 显式使记忆失效 |
| `resolveDispute(claimKey, winnerId)` | 解决冲突事实 |
| `forget(memoryId)` | 删除允许删除的非原始派生记忆及相关索引；不删除 `archival` 原始证据 |
| `export(format)` | 导出 JSON-LD 或 Markdown |
| `explainRecall(traceId)` | 查看召回通道、过滤和排序依据 |
| `checkEmbeddingIntegrity(options)` | 只读检查当前用户的归档向量健康状态 |
| `repairEmbeddingIntegrity(options)` | 有界修复当前用户缺失或不匹配的归档向量 |

## 文档与开发

- [架构说明](docs/architecture.md)：数据流、五层记忆、事实更新、召回与存储设计。
- [TypeScript SDK API](docs/sdk-api.md)：初始化、写入、查询和数据操作示例。

在仓库根目录运行完整检查：

```powershell
npm run check
```

## 许可证

[PolyForm Noncommercial 1.0.0](LICENSE)。允许非商业使用、修改和分发；商业使用需要单独授权。
