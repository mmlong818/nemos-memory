# @nemos/sdk

[English](README.en.md)

嵌入式 TypeScript 长期记忆引擎。默认数据存储为本机 SQLite，适合直接集成到 AI 助理、Agent、知识工具和其他需要跨会话记忆的应用中。

## 安装

当前包尚未发布到 npm registry，需从仓库根目录安装和构建：

```powershell
git clone https://github.com/mmlong818/nemos-memory.git
cd nemos-memory
npm install
npm run build
```

以上默认构建当前 `main` 源码。只有需要复现既有发布快照时，才在安装依赖前执行 `git checkout <对应 tag>`。

构建完成后，在另一个 TypeScript 项目中从本地仓库根目录接入。将占位符替换为包含 `package.json` 的 `nemos-memory` 仓库绝对路径，并保留引号：

```powershell
npm install "<nemos-memory仓库根目录>"
```

安装后的包名为 `@nemos/sdk`，运行时和类型入口分别为 `dist/index.js` 与 `dist/index.d.ts`。

## 初始化

```typescript
import { Nemos } from "@nemos/sdk";

const nemos = new Nemos({
  storage: { type: "sqlite", path: "./nemos.db" },
  llm: { provider: "zhipu", apiKey: process.env.ZHIPU_API_KEY! },
  embedding: { provider: "zhipu", apiKey: process.env.ZHIPU_API_KEY! },
});

const user = nemos.forUser("user-001");
```

`storage` 也可使用 `{ type: "memory" }` 进行临时运行。Embedding 可省略；LLM 还支持 `anthropic`、`openai` 和自定义 Provider。

多用户平台必须先由宿主应用完成认证和租户授权，再把服务端确认的稳定 `tenantId` 传入 `Nemos` 配置，并把可信 `userId` 传给 `forUser()`。不要直接信任客户端提交的身份标识。`scope` 只用于同一用户命名空间内的检索和业务上下文过滤，不是 ACL，不能替代平台鉴权、租户成员校验或资源授权。

## 写入与召回

```typescript
await user.ingest("我现在住在福州。", {
  scenario: "chat",
  contentDate: "2026-07-25",
});

const packet = await user.recall("我现在住在哪里？", {
  maxResults: 8,
  maxTokens: 1200,
});

if (packet.reliable) {
  for (const item of packet.items) {
    console.log(item.memory.content);
    console.log(item.reasons);
  }
}
```

`recall()` 返回结构化 `MemoryPacket`。`search()` 提供兼容的数组视图；`getRelevantContext()` 生成提示词上下文；`explainRecall()` 返回召回轨迹。

明确询问事件发生次数时，`MemoryPacket.event_count` 返回确定性统计。只有“多少次/几次”或事件类型数量等明确事件次数表达会触发；金额、距离、时长、频率及普通对象数量不会触发。统计只使用最终通过可见性、结果数量及 token 预算的 `items`，证据不足时返回 `lower_bound` 或 `ambiguous`，不会把没有证据解释为精确的零次。

事件计数只接受明确完成状态。计划、建议、意向、否定、取消及未知状态不参与次数或下界。多条叙述不会因为文本不同就自动成为多个独立事件；只有明确次数、不同序号/时段等强独立证据才能提高可信下界。对于 `before`、`by`、`截至`、`之前` 等尚未严格解析的截止锚点，或无法把证据时间绑定到已解析范围的情况，结果使用 `unresolved_time_scope` 标记为歧义，且不输出推测性的正下界。

当 reader 文本存在孤立指代且调用者有权读取同源原文时，最小连续上下文通过 `RecallItem.supplemental_evidence` 单独返回。系统先按原有 `maxResults` 和 `maxTokens` 锁定 reader 集合，再仅使用剩余 token 附加补充片段；空间不足时只跳过补片，不删除、替换或挤出任何原证据。补片保留 `source_memory_id`，不覆盖已有 `excerpt`，并计入 `estimated_tokens`。无权限或预算外来源不会出现在补充证据或事件统计的来源列表中。

### 时间检索

`recall(query, { now })` 的 `now` 带显式 UTC offset（如 `+08:00`）时，“今天/昨天”按该固定 offset 的自然日计算；无 offset 或省略 `now` 时默认 UTC，不依赖本机时区。不推断 IANA 时区或夏令时（DST）。

`timeRange.from` / `timeRange.to` 可使用带 offset 的 ISO 8601 时间戳；比较按 epoch 时间进行，相同 epoch 的不同 offset 表示等价。

## 显式结构化事实

```typescript
const fact = await user.write({
  layer: "personal_semantic",
  content: "用户目前住在福州",
  source: {
    authoritative: false,
    origin: "user-statement",
    chain_depth: 1,
  },
  subject: "user:self",
  predicate: "residence.current",
  object: "福州",
  trustTier: 1,
  utteranceMode: "literal",
  validFrom: "2026-07-25",
});

await user.correct(fact.id, {
  content: "更正：我现在住在上海",
  object: "上海",
});
```

事实使用 `claim_key` 收敛。新值不会覆盖历史记录，而是通过有效时间和信念状态成为当前版本。每条记录还会保存 `salience`、`evidence_coverage` 和 `evidence_count`，用于解释长期保留与召回准入。

## 后台写入

```typescript
const handle = await user.ingest(largeText, {
  background: true,
  scenario: "doc-research",
});

const status = await user.getIngestStatus(handle.id);
```

`background: true` 会先同步归档原文，再返回任务句柄。若同时指定 `skipAnalysis: true`，句柄立即显示 `completed`，派生数为 0，后台不会再抽取。同步调用跳过分析时仍返回 `{ archival, derived: [] }`。这两种行为同样适用于 `ingestToStoryline()`。

## 多角色和故事线

```typescript
const story = await user.startStoryline({ title: "上市计划", scope: "project:ipo" });
await user.ingestToStoryline(story.id, "本周讨论了并购计划。");
const result = await user.recall("并购计划", {
  scope: story.scope,
  viewer: { userId: "user-001", storylineId: story.id },
});
```

多角色应用应从可信的会话身份构造 `viewer`，在 `recall()`、`search()` 和 `getRelevantContext()` 中传入。省略 `viewer` 时保留用户级全量可见性，适用于受信任的管理端。

事实去重、冲突处理和反思整合按主题、归属、共享目标集合及敏感标记分组。更正和失效记录继承原记忆的访问限制。显式共享不会合并不同归属的记录。反思会为不同组分别调用模型。

## 场景

内置场景包括：

- `chat`
- `diary`
- `meeting`
- `doc-research`
- `coding`
- `voice-transcript`

场景会影响抽取重点、允许的记忆层、时间处理和敏感性，但不会改变不可变来源约束，也不能替代宿主应用的授权检查。

## 数据操作

```typescript
await user.invalidate(memoryId, "用户确认该事实已失效");
await user.resolveDispute(claimKey, winnerMemoryId);
await user.forget(memoryId);

const json = await user.export("json-ld");
const markdown = await user.export("markdown");
```

`forget(memoryId)` 只删除当前用户命名空间中允许删除的非 `archival` 派生记忆及相关索引。原始 `archival` 证据保持不可变；当前公开 SDK 没有 `burn` 或 `purge` API，不能把 `forget()` 描述为物理清除全部用户数据。

## 性能与规模

SQLite 的中文无向量回退在当前 tenant/user 范围内扫描文本。为兼容存量非 canonical 时间，时间检索使用 epoch 表达式，不能充分复用旧的文本时间索引。

全量 `export()` 一次性物化用户的全部记录，内存占用随记录量增长。本轮最终基准未重跑。

## 陈述审计

在 `features.realWorldEvents.mode: "shadow"` 下，`semanticStatements.mode` 可设为 `"local"` 或 `"llm"`，默认 `"off"`。`local` 同步运行且不调用模型；`llm` 在原文提交后由后台队列处理，不等待提议或复核就返回写入结果。`timeoutMs` 只控制提议，默认 1500 ms、最多 5000 ms；`reviewTimeoutMs` 单独控制复核，默认 15000 ms、最多 30000 ms。

```ts
const audit = nemos.realWorldEventShadow();
await audit.flushStatementReviews();
const rows = audit.listStatementAnalyses(access, { sourceId: archivalId });
```

`access` 应由可信应用填充，包含当前调用者授权的租户、用户、scope、可见性分区和 viewer。`processingStatus` 区分 `pending`、`completed` 和 `failed`；失败时读取 `errorCode`，语义判断读取 `stage`。`verified` 仅表示有语义支持，不代表确认事实：`mayModifyMemory` 始终为 `false`。引文范围是不可变原文中的 UTF-16 半开区间，撤销后不再返回对应证据。审计不参与召回。

每个租户同时最多处理 2 个任务，每个 provider 策略最多保留 128 个未完成任务；超出时原文仍提交，审计记录 `queue_full`。`flushStatementReviews()` 只等待当前实例有权处理的策略队列。

内置 provider 按实际提供商、模型和凭据派生稳定指纹；数据库不保存凭据明文。自定义 provider 不以 `name` 作为路由依据：不设 `semanticStatements.providerPolicyId` 时，只有创建任务的 SDK 实例可以执行，正常关闭时未完成任务标为失效。需要在同策略实例之间续跑时，设置相同的稳定 `providerPolicyId`，例如 `"eval-replay-v1"`。由应用保证这个 ID 只对应同一个端点、模型、账户、外发权限和配置；换路由或凭据时用不同 ID。该字段不是凭据，不要填 API Key。内置 provider 也可用这个字段进一步隔离策略。

SQLite 只有在匹配策略运行时才能续跑；已过期的租约可以接管，实例如果空闲且已停止轮询，需要显式 flush 或重开。没有稳定策略 ID 的 custom 实例崩溃后不可接管。旧版无策略标识的任务只标为失效，不迁移到任何 provider。崩溃时已发送的请求可能由同策略重试，但同一来源和分析版本只保留一条结果。内存存储在关闭后不保留任务。

陈述审计的 `disposition` 与 `stage` 分开：它区分 `supported`、`rejected`、`ambiguous`、`needs_context`、`needs_evidence`、`review_failed` 和 `none`，不替换旧的 `stage` 或 `processingStatus`。`diagnostics.evidenceTrace` 记录提议或各轴复核的原始引用范围、实际范围、是否补全及原因码，不存额外原文。升级后，同一来源的新结果优先于旧版本；仍处于待处理的旧版本审计不会显示为当前可处理任务。

## 关键证据旁路

`features.keyEvidenceShadow.enabled` 默认关闭。开启后，在同一个 `UserMemory` 句柄上把一次真实 `recall()` 返回的原始 `packet` 交给 `recallKeyEvidenceShadow(packet, options?)`；复制、反序列化的包或其他句柄签发的包不可用。此旁路不重跑召回，不调用模型或嵌入，不变更原 `packet`、读者文本或排序。

```ts
const packet = await user.recall(query, { viewer, entities: ["Copper relay", "Bronze relay"] });
const shadow = user.recallKeyEvidenceShadow(packet, { viewer, maxChars: 700, maxFragments: 4 });
```

候选只来自正式召回命中项及其调用当时已授权的同源归档。旁路再次检查当前授权、scope、时间范围和撤销状态；需要 team、agent 或 storyline 权限时，应用必须重新提供当前可信 `viewer`，晚到的新增权限不能扩大原包。敏感原文不参加旁路。返回的文本是原文切片，`start/end` 为 UTF-16 半开区间；默认最多 900 个字符、4 片，分别上限 2400、8。`includeAdjacent: false` 可禁用同段相邻句。

`coverage` 是候选对比项、指标和时间锚点的覆盖情况，不是答案、总额或排序结论。`partial` 表示覆盖不全，`no_evidence` 表示没有足够证据；不会用不相干原文补齐。`entities` 可用于明确比较对象。

## 关闭

```typescript
await nemos.close();
```

关闭会等待正在执行的后台任务完成，再释放 SQLite 连接。

## 许可证

PolyForm Noncommercial 1.0.0。
