# 独立真实世界事件层设计（alpha.30：语义 shadow 抽取与可逆审计开发中，其余为提案）

> 当前实现状态：alpha.30 延续独立 `real_world_*` 存储、候选投影、revision、observation membership、同分区 identity assessment 和显式可逆审计操作。`shadow` 默认使用本地语义抽取器，从 archival 原文生成可定位的主体、谓词、对象、状态、数量与时间候选；`semanticExtraction.mode: "llm"` 才启用结构化模型通道。评估只记录 `same` / `possible` / `distinct`，不会自动归并。忘记或失效来源时会逻辑撤回 observation、关闭 active membership，并在无剩余 active 支持时撤回投影。事件表不复制 memory 正文。
>
> 当前接口：`nemos.realWorldEventShadow()` 仅在 `mode: "shadow"` 下返回实验性审计面。`diagnose(access)` 查看一个授权分区及抽取诊断；`merge`、`split` 与 `revert` 接受幂等键、预期 revision 和原因，使用 operation manifest 与存储事务执行显式变更。低层 `extractSemanticEventCandidates` 也已导出。`access` 及其 tenant/user context 必须由宿主从可信认证上下文构造，包含 tenant、user、space、visibility partition 与 viewer；客户端自报字段不是权限票据。
>
> 兼容性与开关：默认 `features.realWorldEvents.mode` 为 `"off"`，不写 observation、projection 或 operation。显式设为 `"shadow"` 时旁路写入独立存储，默认本地抽取且不请求模型；只有 `semanticExtraction.mode: "llm"` 才调用配置的 SDK LLM 或隔离 provider。事件层不参与旧 reader 的候选、排序、正文、`maxResults`、token 预算、时间答案或现有 `event_count`。`mode: "read"` 仍只是保留值，不开放事件 reader。关闭开关可停止新的事件层写入，无须回写或迁移现有五层记忆。
>
> 安全边界：模型输出按不可信输入处理。evidence 必须精确匹配 archival 原文的唯一子串或给定起止位置，主体、对象、谓词、数量和 `time_text` 也必须由同一 evidence 支持；模型不能注入原文不存在的日期。相对日期只按 memory 的 `event_at` 或 `valid_at` 锚定，禁止用 `created_at` 冒充事件时间。第一人称解析为当前 user，其他实体 ID 按 tenant/user/space/visibility 分区，命名实体保持 provisional，模糊代词保持 ambiguous。模型失败保留本地受控候选并记录诊断。
>
> 配置与调用示例：本地默认使用 `features: { realWorldEvents: { mode: "shadow", resolverVersion: "identity-shadow-v2" } }`；可选模型通道增加 `semanticExtraction: { mode: "llm" }`。随后通过 `const audit = nemos.realWorldEventShadow()`，并以宿主授权的 `access` 调用 `audit.diagnose(access)`。显式变更可调用 `audit.merge(access, ids, { idempotencyKey, reason, expectedRevisions })`，再以返回的 operation ID 调用 `audit.revert(...)`。
>
> 已知限制：本地规则和结构化模型通道都不是通用事件理解器，共指、复杂时区与跨句事件仍有限；LLM 模式会让 shadow 写入等待 provider，宿主需负责超时、成本和数据发送策略。尚无自动 merge、完整删除闭包、关系投影、worker/lease/cursor/dead-letter 行为、重放、统计或生产事件 reader。多实例并发、故障注入及本文定量门槛仍未验收，access 构造也没有稳定的高层 helper。alpha.30 的表、投影格式、抽取和审计 API 均为实验性边界，切回 `off` 不会自动物理删除已有 shadow 数据。

## 1. 目标与边界

本提案为 Nemos SDK 增加一个与五层记忆并列、可独立演进的“真实世界事件层”。它要回答的是：**现实中可能发生了什么、何时发生、谁参与、有哪些观测支持或反驳、当前为何将若干观测视为同一次事件**。

事件层不替代消息、归档证据或事实层：

| 概念 | 含义 | 例子 | 是否等于真实世界事件 |
|---|---|---|---|
| 消息（message） | 某人在某会话中发送的一段原始载荷 | “我昨天去了两次医院” | 否；一条消息可描述 0、1 或多个事件 |
| 归档记忆（archival memory） | SDK 保存的不可变原始证据 | 上述消息的 archival 记录 | 否；它是证据载体 |
| 声明/事实（claim） | 对主体、谓词、对象及有效期的断言 | “用户当前住在福州” | 否；它描述世界状态，可跨多个事件持续为真 |
| 观测（observation） | 某来源对某次可能发生事项的有方向证据 | 消息称“昨天 10 点到院” | 否；观测可误报、重复、冲突或只覆盖事件一部分 |
| 真实世界事件（real-world event） | 对同一次现实发生事项的版本化、可纠错投影 | “2026-12-26 上午的一次医院就诊” | 是；但它仍是系统投影，不宣称掌握客观真相 |
| 生命周期事件（现有 `EventMetadata`） | 一次 SDK 写入及抽取流程的顺序与阶段记录 | archival append 的 `event_seq` | 否；这是处理事件，不是现实事件 |

术语上，本文始终使用“写入事件”指现有 `EventMetadata`，使用“真实事件”指拟议的 `RealWorldEvent`。代码和数据库命名必须使用 `real_world_*` 前缀，避免把两者混淆。

### 1.1 设计目标

1. 同一现实事件可以由多条消息、多种传感器和多个派生事实共同支持，而不会按叙述条数重复计数。
2. 归并、拆分、纠错、撤销和删除传播均可审计、可重放、可恢复。
3. 权限先于实体解析、归并、统计与关系扩展；任何跨可见性边界的推断都不得发生。
4. 乱序到达、重复投递、重试和版本升级产生确定性结果。
5. 统计明确给出范围、可信下界和可能上界，不把“没看到”解释为精确零。
6. 默认关闭并可 shadow 旁路验证；未达到门槛前不影响旧 reader。

### 1.2 非目标

- 不把 episodic memory 改名后当作事件层。
- 不把 LLM 摘要当作客观事实，也不做“世界真相数据库”。
- 不在第一阶段提供跨用户、跨租户的自动事件归并。
- 不在第一阶段支持连续轨迹、视频帧级事件或任意时空拓扑推理。
- 不改变现有 `Memory`、`recall()`、`search()`、`event_count` 的返回语义。
- 不承诺从旧数据自动、无歧义地重建真实事件；历史回填只能产生可区分的候选观测。

## 2. 当前 SDK 的真实基础

本方案基于当前代码，而不是假设中的架构：

- 五层 `Memory` 是当前公共数据模型，`archival` 与四种 derived layer 共用结构；`content` 对 archival 是原文，对 derived 是提取内容（`src/types.ts:16-34, 231-311`）。
- `Memory.event_at` 是单个可选 ISO 时间；它没有时间精度、区间、时区来源或多个时间候选的结构（`src/types.ts:306-315`）。
- 当前 claim 由 `subject_id + predicate + context_dimensions` 形成身份，并有 `object_json`、规范化版本、双时间和 belief state（`src/types.ts:153-165, 264-279, 359-380`；`src/claims.ts`）。
- 当前“事件”生命周期以 archival ID 为 `event_id`，按 `tenant + user + space` 分配 `event_seq`，记录 append/extract/persist/link/schedule/complete 阶段（`src/lifecycle.ts:35-57, 101-173, 204-226`；`src/types.ts:1259-1308`）。该对象是写入处理记录，不是现实事件。
- 事实对账在事务中完成，按有效时间、`event_seq`、信任级别和稳定 ID 决定确认、取代、争议或保留历史（`src/reconcile.ts:27-179, 319-335`）。
- provenance 当前只有 `extracted_from`、`consolidated_from`、`corrected_from` 三类边（`src/types.ts:190-197`），纠错会把没有独立来源的下游派生记忆标为 stale（`src/reconcile.ts:182-220`）。
- 身份已支持可逆 `MERGE`/`SPLIT` 操作，并在事务中记录受影响记忆状态（`src/types.ts:213-223`；`src/claim-service.ts:162-235`）。事件层应复用其“追加操作 + 可逆投影”思想，不应直接覆写历史。
- 可见性与主题 `scope` 正交；默认是用户私有，归属与显式共享共同决定读取权限（`src/visibility.ts:1-34, 52-92, 105-126`）。
- SQLite 将 archival 设为不可更新、不可删除；现有 `forget()` 只删除非 archival 记忆及部分索引/来源边，不提供 archival burn（`src/storage/schema.ts:317-330`；`src/user-memory.ts:900-914`；`src/storage/sqlite-impl.ts:830-851`）。因此本文区分“逻辑撤回”“派生传播删除”和“物理清除”，不会假定当前已有完整 GDPR burn。
- 当前 reader 在融合、过滤、排序、投影后执行 `applyPacketBudget`，再用剩余 token 添加补充证据，最后才计算事件次数（`src/recall.ts:241-314`）。事件层未显式启用前不得进入这些步骤。

## 3. 不变量

以下不变量是实现前置条件：

**E1 独立对象。** `RealWorldEvent` 不存入任何 `Memory.layer`，也不复用 `Memory.id`、archival `event_id` 或 claim key。

**E2 证据不等于结论。** observation 永远保留自己的来源、方向和不确定性；归并只改变当前投影，不销毁原观测。

**E3 权限先行。** 先按 `tenant_id + user_id + visibility partition` 过滤，再做候选生成、实体解析、归并、关系扩展和统计。无权限记录既不能出现在结果中，也不能影响分数、计数、是否存在或耗时侧信道。

**E4 分区内归并。** 自动归并仅允许相同 `tenant_id`、`user_id`、`space_id` 和 `visibility_key`；敏感标记不同也视为不同分区。跨分区只能由具有双方读取及共享权限的显式管理操作完成，第一阶段不实现。

**E5 追加操作。** 归并、拆分、纠错、撤回、关系修订和删除均写入不可变 operation log；物化表是可重建缓存。

**E6 可逆。** 每次 merge 必须能由 split 或 revert 恢复到操作前的成员、关系、状态和统计贡献；不得依赖 LLM 重新生成旧状态。

**E7 确定性。** 相同输入集合、配置版本、词表版本和算法版本，不论到达顺序或进程重启次数，重放后的 canonical JSON 与排序必须一致。

**E8 旧 reader 零影响。** `realWorldEvents.mode` 未配置或为 `"off"` 时不得创建事件 worker、执行事件 SQL 或改变任何旧 API 结果；shadow 模式不得改变旧 reader 的候选、顺序、正文、`estimated_tokens` 或 trace。

**E9 删除闭包。** 来源失效或被删除时，所有只依赖该来源的事件投影、关系和统计贡献必须在同一授权边界内传播为失效；有独立来源的对象保留但重算置信度和上下界。

**E10 不伪造精确度。** 未知时间、重复身份、范围外证据、计划/意向和互相矛盾的观测不能被静默压成精确事件或精确计数。

## 4. 拟议领域模型

以下 TypeScript 仅定义评审目标，并非当前导出类型。

```ts
type EventStatus =
  | "candidate"      // 有观测，但尚未达到晋升门槛
  | "confirmed"      // 达到确定性或证据门槛
  | "disputed"       // 关键属性存在未解决冲突
  | "cancelled"      // 计划曾存在，后被取消；不等于已发生
  | "retracted"      // 来源明确撤回事件声明
  | "superseded"     // 被新的事件 revision 取代
  | "deleted";       // 逻辑删除，不参与读取或统计

type ObservationDirection = "supports" | "contradicts" | "updates" | "retracts";
type TimePrecision = "instant" | "minute" | "hour" | "day" | "week" | "month" | "quarter" | "year" | "unknown";

interface EventTime {
  start: string | null;          // 规范化 ISO 8601；未知时为 null
  end: string | null;            // 闭开区间 [start, end)；点事件可相等
  precision: TimePrecision;
  timezone: string | null;       // IANA 或显式 offset；不得从机器时区暗推
  original_text?: string;
  resolution: "explicit" | "contextual" | "inferred" | "unknown";
  confidence: number;            // 0..1，仅用于解释，不单独决定归并
}

interface EventParticipant {
  entity_id: string;
  role: string;                  // 受控角色词表 ID，不是任意展示文本
  resolution: "resolved" | "provisional" | "ambiguous";
}

interface RealWorldEvent {
  id: string;                    // rwe:<uuidv7-or-content-derived-id>
  tenant_id: string;
  user_id: string;
  space_id: string;
  visibility_key: string;
  event_type: string;            // 受控事件类型 ID
  status: EventStatus;
  time: EventTime;
  location_entity_id: string | null;
  participants: EventParticipant[];
  attributes: Record<string, unknown>;
  confidence: number;
  revision: number;
  event_seq_min: number;
  event_seq_max: number;
  schema_version: number;
  vocabulary_version: number;
  resolver_version: string;
  created_at: string;
  updated_at: string;
}

interface EventObservation {
  id: string;                    // rwo:<stable hash>
  tenant_id: string;
  user_id: string;
  space_id: string;
  visibility_key: string;
  source_memory_id: string;      // archival 或 derived memory
  source_write_event_id: string; // 现有 EventMetadata.event_id
  source_fragment: { start: number; end: number } | null;
  direction: ObservationDirection;
  asserted_event_type: string;
  asserted_time: EventTime;
  asserted_participants: EventParticipant[];
  asserted_attributes: Record<string, unknown>;
  occurrence_ordinal: number | null;
  extractor: string;
  extractor_version: string;
  source_trust_tier: number;
  idempotency_key: string;
  created_at: string;
  retracted_at: string | null;
}
```

`RealWorldEvent` 是当前 revision 的投影。完整历史由 observation、membership、revision 和 operation log 提供。事件正文不应复制整条消息；审计展示通过授权后按 observation 回到 source memory，并只取必要片段。

### 4.1 声明与观测

一个来源中的每个可独立证伪陈述生成一条 observation：

- “我昨天去了两次医院”至少生成两个 ordinal 不同的 occurrence observation，不能只生成一条带 `count=2` 的事件。
- “我计划周五去医院”生成 `plan`/`intention` 类观测，不生成 `confirmed` 的已发生事件。
- “我没去医院”生成针对候选事件的 contradicts observation；如果无法定位候选，只保留否定观测，不凭空创建一个“未发生事件”。
- “会议改到周四”是 updates observation；旧时间保留在 revision 历史中。
- LLM 对同一消息的重复抽取必须因稳定 `idempotency_key` 收敛为同一 observation。

### 4.2 受控词表

事件层不得以自由文本 `type` 参与归并。词表采用版本化注册表：

| 注册表 | 最小字段 | 规则 |
|---|---|---|
| `event_type_registry` | `id`、父类型、aliases、required roles、发生态规则、版本 | 类型 ID 永不复用；废弃只加 alias/迁移映射 |
| `event_role_registry` | `id`、适用 event type、允许实体 kind、基数 | 例如 `attendee`、`provider`、`destination` |
| `event_relation_registry` | `id`、方向、对称性、传递性、时间约束 | 不允许调用方提交未注册关系参与推理 |
| `event_attribute_registry` | key、value type、单位、规范化器、敏感级别 | 未注册属性进入 `opaque`，不参与自动归并 |

v1 只提供小型通用词表，例如 `visit`、`meeting`、`purchase`、`travel`、`medical_encounter`、`communication`、`task_execution`；领域扩展由应用显式注册。`other` 允许保存但禁止自动归并和精确统计。

### 4.3 实体

实体引用使用稳定 `entity_id`，展示名只作为 alias。实体解析结果分为 resolved、provisional、ambiguous：

- provisional 可参与候选召回，但不能作为跨消息自动归并的唯一强键；
- ambiguous 不自动选第一个候选，统计的上界可包含、下界不得包含；
- 身份 merge/split 应通过事件 operation 投影，不直接改写 observation；
- 事件实体解析必须在可见性过滤后执行，禁止用无权限 alias 改善当前分区的解析。

### 4.4 时间与精度

时间使用区间而不是单一 `event_at`：

- `day` 精度的“2026-12-26”规范为该时区自然日 `[00:00, next day 00:00)`；
- `month`、`year` 同理，区间不人为缩成某个瞬间；
- “上午”“月底”等模糊表达保留原文及 contextual/inferred 标记；
- 无显式 offset/IANA 时区时，不读取机器本地时区；若调用方也未提供上下文时区，则 `timezone=null`，只保留 local civil interval，禁止跨时区精确排序；
- 区间重叠是归并候选信号，不是归并结论；精度不同不得简单比较字符串；
- 修改时间产生新 revision。若修正导致两个事件不再相容，执行 split，而不是覆盖旧 event。

## 5. 关系模型

事件关系独立于 observation membership：

| 关系 | 含义 | 自动推理限制 |
|---|---|---|
| `part_of` | A 是 B 的组成阶段 | 仅同分区；禁止自动传递超过 2 跳 |
| `causes` | A 被证据声明为 B 的原因 | 不从时间先后自动推出 |
| `enables` | A 为 B 提供条件 | 不等同因果 |
| `follows` / `precedes` | 有证据支持的顺序 | 时间重叠时不得自动生成 |
| `same_series` | 同一系列的不同 occurrence | 不得用于去重计数 |
| `corrects` | 新事件 revision 修正旧投影 | 必须指向 revision/operation |
| `duplicates_candidate` | 可能是同一事件 | 仅候选，不影响计数下界 |

每条关系包含 `source_observation_ids`、置信度、resolver version、创建 operation 和状态。删除或撤回最后一条支持证据后，关系变为 inactive；不得保留“无来源关系”。对称关系必须由单条规范化边表达，不能写两条独立边造成重放差异。

## 6. 存储设计

SQLite 与内存实现都需要同一语义。拟议表如下，均为新增表，不修改五层 memory 表：

| 表 | 用途 | 主键/关键约束 |
|---|---|---|
| `real_world_observations` | 不可变观测 | `id`；唯一 `(tenant_id,user_id,idempotency_key)` |
| `real_world_events` | 当前事件投影 | `id`；所有查询带 tenant/user/space/visibility |
| `real_world_event_revisions` | 每次投影快照 | `(event_id,revision)`；canonical JSON + hash |
| `real_world_event_memberships` | observation 到 event 的版本化成员关系 | `(observation_id,valid_from_op)`；同一时刻最多一个 active event |
| `real_world_event_relations` | 事件关系及来源 | `id`；规范化端点与 relation type |
| `real_world_event_operations` | append/merge/split/correct/retract/delete/rebuild | `id`；唯一 idempotency key |
| `real_world_event_cursors` | shadow/materializer 水位 | 分区 + resolver version |
| `real_world_event_leases` | 单分区解析租约 | 分区 + resolver version |
| `real_world_event_dead_letters` | 达到重试上限的确定性失败 | operation/observation + error digest |
| `real_world_event_vocab_*` | 词表快照及迁移映射 | `(registry_id,version)` |

所有 JSON 入库前必须：对象 key 排序、集合按稳定键排序、数值拒绝 NaN/Infinity、时间规范化、Unicode 采用同一 normalization 版本。revision hash 为 canonical JSON 的 SHA-256；它是重放验收依据，不作为权限或真实性证明。

索引至少覆盖：

```text
(tenant_id, user_id, space_id, visibility_key, status, time_start, id)
(tenant_id, user_id, source_memory_id)
(tenant_id, user_id, source_write_event_id)
(tenant_id, user_id, event_type, time_start, time_end)
(tenant_id, user_id, operation_seq)
```

不允许只按全局 event ID 读取后再在应用层判断 owner。所有 storage 方法签名必须显式携带 namespace；无 namespace 的管理 API 不进入公共 `UserMemory`。

## 7. 写入、解析与生命周期

### 7.1 模式

```ts
features: {
  realWorldEvents?: {
    mode?: "off" | "shadow" | "read"; // 默认 off
    vocabularyVersion?: number;
    resolverVersion?: string;
    maxAttempts?: number;               // 默认 3
    leaseMs?: number;                   // 默认 30_000
  }
}
```

- `off`：不创建表以外的工作负载，不抽取、不写 observation、不读事件；旧行为完全不变。
- `shadow`：archival 和 derived 按旧路径提交成功后，旁路投递事件抽取；只写事件表与对比指标。失败只记录事件层错误，不改变 ingest 结果。
- `read`：开放独立事件 API。旧 `recall/search/getRelevantContext` 仍不读取事件层；事件读取只能通过新 API 或未来显式 `reader: "events"` 选项。

不在第一阶段提供“自动注入旧 recall”的模式。若将来增加，必须作为新的显式模式单独评审。

### 7.2 处理顺序

1. 旧 ingest/write 事务按当前语义提交。
2. 在同一旧事务中只追加一个轻量 outbox 标记，或由现有 lifecycle complete 水位扫描；shadow 不得延长旧调用的 LLM 路径。
3. worker 取得 `(tenant,user,space,visibility,resolver_version)` 租约。
4. 先加载并校验来源可见性，再抽取 observation；每个 observation 使用稳定 idempotency key。
5. 将 observation 插入、候选检索、归并决策、operation、membership、revision 与 cursor 更新放在**一个 SQLite 事务**中。
6. 提交后再发指标。进程在提交前崩溃则整批回滚；提交后崩溃则因 idempotency key 重试无副作用。
7. 失败按确定性退避重试；达到上限写 dead letter，不推进越过失败 observation 的分区水位，除非操作员显式 quarantine。

### 7.3 当前同一性评估与未来归并判定

alpha.29 当前只生成可解释的 identity assessment，不自动 merge。只有以下条件同时满足时才判为 `same`：tenant/user/space/visibility 分区和 event type 相同；两侧都不是 negated；occurrence state 相同；时间起止完全一致；至少一个 resolved participant 相同；两侧非空 `identity_anchor` 完全一致。锚点由来源子句做 NFKC 与小写规范化后，去掉日期、第一人称代词、通用事件动作/状态词、次数和泛化词，仅保留长度至少为 2 的去重词元并与 event type 一起哈希；锚点缺失或不一致只能得到 `possible`，不能凭相同日期和主体判为 `same`。

当前硬阻断包括：分区或 event type 不同、negated observation、确定不相交的时间、resolved 主体明确不同，以及同一 source write event 中明确不同的 occurrence ordinal。状态不同返回 `possible`，由人工复核；identity assessment 本身不移动 membership。

未来自动归并仍采用“硬阻断 + 可解释评分”，不允许 LLM 单票决定：

硬阻断包括：分区不同、互斥 event type、明确不同 occurrence ordinal、时间区间确定不相交且不属于可持续事件、关键参与者明确不同、任一观测已 retract/delete。

候选评分只使用版本化特征：event type、时间区间重叠、稳定实体、同一性锚点、位置、强属性和来源独立性。未来自动 merge 需同时满足：

- 无硬阻断；
- 至少两个独立强特征，其中至少一个为时间或 resolved entity；
- 分数达到版本化阈值；
- 最佳候选与次佳候选有最小 margin；
- 不会把两个明确 ordinal 合并。

未达到阈值时创建 candidate event 或 `duplicates_candidate` 关系，不做 merge。所有决策写明 feature vector、阈值和 resolver version。该自动 merge 流程及阈值在 alpha.29 尚未实现；当前 merge 只能由显式审计操作触发。

## 8. 可逆归并、拆分与纠错

### 8.1 操作语义

| 操作 | 输入 | 原子效果 | 逆操作 |
|---|---|---|---|
| `APPEND_OBSERVATION` | observation | 插入观测并建立初始事件 | `RETRACT_OBSERVATION` |
| `MERGE_EVENTS` | 2..N active events | 新建 canonical revision，移动 active memberships，旧 event 标 superseded | `SPLIT_EVENT` 或 `REVERT_OPERATION` |
| `SPLIT_EVENT` | event + observation partitions | 创建 N 个事件，按明确分组移动 memberships，重建关系 | `REVERT_OPERATION` |
| `CORRECT_EVENT` | event + patch + evidence | 新 revision；不改 observation 原文 | `REVERT_OPERATION` |
| `RETRACT_OBSERVATION` | observation + reason | observation inactive，重算事件/关系/统计 | `RESTORE_OBSERVATION`（有权限且未 burn） |
| `DELETE_SOURCE` | source memory | 传播删除其 observations 及无独立来源派生 | 物理 burn 后不可逆 |

merge 不选择并覆盖“赢家行”。它创建新 revision 并保存完整 `before` membership manifest。split 必须由 observation ID 的显式分组驱动；未分配 observation 留在 disputed candidate，不可静默丢弃。

### 8.2 纠错传播

纠错从来源图向外传播：

```text
source memory
  -> observations
  -> memberships / event revisions
  -> event relations
  -> statistics materialization / caches
```

每个节点检查是否仍有独立 active 来源。没有则 inactive/deleted；仍有则重算。传播使用 operation ID 去重并记录闭包摘要。禁止反向修改 archival 原文；用户纠错应像当前 `correct()` 一样追加新的权威来源，再撤回或反驳旧 observation。

## 9. 乱序、并发与恢复

### 9.1 乱序

现有 `event_seq` 可作为同一 space 的稳定 ingest 顺序，但真实发生时间可能更早。事件层同时保存：

- `source_event_seq`：来源写入顺序；
- `asserted_time`：观测声明的世界时间区间；
- `operation_seq`：事件层物化顺序。

晚到观测不得直接覆盖较早写入的 revision。解析器将该观测插入全集，按 `(asserted time bounds, source_event_seq, observation_id)` 的稳定顺序重新计算受影响 connected component。结果可能是 confirm、merge、split 或 historical revision；相同输入全集必须得到相同 hash。

### 9.2 并发

- 单分区同一 resolver version 只允许一个 active lease holder。
- 每个写 API 接受调用方 `idempotencyKey`；服务端唯一约束是最终防线。
- 事务提交使用 compare-and-swap：`expectedRevision` 不匹配返回 conflict，不自动覆盖。
- SQLite busy/进程崩溃可重试；业务冲突不可盲重试，需重新读取 revision。
- 多进程争抢 lease 时按数据库时间和 lease token 校验，旧 owner 即使恢复也不能提交。
- 内存存储需模拟相同的原子性和 CAS 结果，不能因测试实现简化语义。

### 9.3 确定性重放

提供离线 `rebuildEventProjection`（拟议管理 API）：

1. 固定 schema/vocabulary/resolver/normalizer 版本。
2. 按 namespace 读取 active observations 和 operations。
3. 在临时表重建投影，不读取当前 event rows 作为算法输入。
4. 比较 event、membership、relation、统计 manifest 的 canonical hash。
5. shadow 时只报告差异；显式 promote 才以单事务交换投影版本。

不得在重放中调用非零温度 LLM。LLM 只可生成已持久化 observation 候选；重放消费已固定的 observation JSON。词表或规范化升级必须产生新 projection version，不能让同一版本随时间漂移。

## 10. 版本与迁移

事件层使用独立版本，不提升当前 `Memory.schema_version`：

| 版本 | 控制对象 | 迁移策略 |
|---|---|---|
| `event_schema_version` | 表与 JSON 结构 | expand -> backfill shadow -> verify -> read；先兼容读，后停止旧写 |
| `vocabulary_version` | 类型、角色、关系、属性 | 旧 ID 永久可解析；alias 映射版本化 |
| `resolver_version` | 候选与归并算法 | 并行 projection，不原地改旧结果 |
| `normalizer_version` | 时间、实体、单位规范化 | observation 保留原值，新 projection 重算 |

迁移必须可中断恢复并记录 cursor。任何 destructive cleanup 都在至少一个发布周期后、确认 rollback window 结束后执行。第一阶段只做新增表，不修改现有 memory 表、索引、触发器和公共类型。

## 11. 隔离、权限与敏感数据

### 11.1 权限顺序

每个读取和写入流程固定执行：

1. 验证 tenant/user namespace；
2. 根据可信会话身份构造 viewer；
3. 过滤 owner/sharedWith 和 sensitive 权限；
4. 在过滤后的集合内做候选、关系扩展和统计；
5. 最后做 limit/token 投影。

禁止先全局归并再过滤结果，因为无权限证据可能改变 event 是否存在、置信度、关系或计数。`visibility_key` 只用于快速分区，读取仍须通过正式 `canView` 等价逻辑验证，不能把 hash 当权限票据。

### 11.2 删除与派生传播

删除分三级：

| 级别 | 行为 | 当前可实现性 |
|---|---|---|
| 逻辑撤回 | observation/event 不再参与读取和统计，保留审计 | 事件层应实现 |
| 来源删除传播 | 删除 derived source 时同步失活其 observation，重算所有派生 | 事件层应实现；需补齐跨表闭包 |
| 物理 burn | 清除 archival、观测、revision 载荷、索引、缓存和可识别日志 | 当前 SDK 未提供完整 archival burn，需另行安全设计 |

当用户撤销共享或 sensitive 权限变化时，不把同一 event 跨权限“拆一半后继续暴露”。应按新的 visibility partition 重建各自投影；旧跨界 projection 立即不可读并排队清理。指标和 dead letter 不保存正文、实体名或 source excerpt，只保存不可逆摘要和计数。

## 12. 统计范围、下界与上界

事件统计只通过独立 API 返回，不能复用当前 `MemoryPacket.event_count` 的名称或暗中改变其算法。

```ts
interface EventCountResult {
  scope: {
    tenant_id: string;
    user_id: string;
    space_ids: string[];
    viewer_partition: string;
    event_types: string[];
    time_range: EventTime | null;
    statuses: EventStatus[];
  };
  lower_bound: number;
  upper_bound: number | null; // null 表示开放上界
  certainty: "exact" | "bounded" | "lower_bound_only" | "ambiguous";
  counted_event_ids: string[];
  ambiguous_groups: Array<{ candidate_event_ids: string[]; min: number; max: number | null }>;
  excluded: Record<string, number>;
  projection_version: string;
}
```

计数规则：

1. 先固定 viewer、space、event type、时间区间、状态与 projection version；范围缺失不得声称全局统计。
2. 下界只计 `confirmed` 且彼此被证明独立的事件；candidate、disputed、planned、cancelled、retracted、deleted 不进入下界。
3. 每个 unresolved duplicate component 对下界贡献 1（若至少一个 confirmed），对上界贡献该组件内最多可独立成立的候选数。
4. ambiguous entity/time 与范围相交但无法证明在范围内时，不进下界；可进入上界。
5. observation 中明确 ordinal/count 可提高上界或拆出 occurrence，但必须有可审计映射；“经常”“多次”不能转成任意数字。
6. 若所有可见、合格事件均确认、无 duplicate/dispute/unknown time，且查询范围是闭合的，才返回 exact。
7. 零结果只有在查询范围闭合、数据覆盖可证明且无 unresolved/dead-letter gap 时才是 exact 0；否则为 lower bound 0，upper bound 为 null 或可计算值。

统计不得受旧 reader 的 `maxResults` 或 token budget 限制；它有独立扫描上限与 `partial`/cursor 语义。相反，若未来把统计摘要放入 reader，必须在旧 reader 完成后使用剩余预算，且绝不能改变已选 item。

## 13. 拟议公共 API

所有 API 均为拟议，当前不存在：

| API | 权限与事务 | 并发/恢复 | 结果 |
|---|---|---|---|
| `observeEvent(input, {idempotencyKey})` | 调用者可写来源分区；observation + operation + projection 单事务 | 幂等重试；失败不留半条 projection | observation、event revision |
| `getEvent(id, {viewer, projectionVersion?})` | 先 namespace/visibility，再取 source 摘要 | 只读快照 | 单事件及授权来源 |
| `queryEvents(query, {viewer, scope, timeRange, cursor})` | 权限先于候选和关系扩展 | 固定 projection version 的稳定 cursor | 事件页，不修改旧 reader |
| `countEvents(filter, {viewer})` | 与 query 相同权限闭包 | 固定 projection version | exact/bounds + 排除原因 |
| `mergeEvents(ids, {expectedRevisions, reason, idempotencyKey})` | 需所有 event 的管理权限；单事务 | CAS；可 revert | operation + canonical revision |
| `splitEvent(id, groups, {expectedRevision,...})` | 显式 observation 分组；单事务 | CAS；未分配项不得丢失 | operation + 新事件 revisions |
| `correctEvent(id, patch, {evidenceIds, expectedRevision,...})` | patch 字段级校验；追加 revision | CAS；可 revert | operation + revision |
| `retractObservation(id, reason, ...)` | 必须可管理来源；传播闭包单事务或可恢复 saga | operation ID 去重 | 受影响 manifest |
| `deleteEventSource(sourceMemoryId, ...)` | 仅删除授权来源；不得越界 | 可恢复传播 cursor | 删除闭包报告 |
| `replayEvents(namespace, versions, {dryRun})` | 管理 API；默认 dry run | 临时 projection + hash 比对 | diff manifest |
| `getEventOperation(id)` | 审计权限 | 只读 | 脱敏 operation |

事务过大时，删除传播可使用可恢复 saga，但对 reader 必须先写 namespace tombstone，使旧 projection 立即不可见；后续物理清理不能造成“删一半仍可读”。

## 14. 旧 reader 的零影响合同

事件层的发布必须用 golden test 锁定以下合同：

1. `mode=off` 时，同一数据库输入下 `recall()`、`search()`、`getRelevantContext()` 和 `explainRecall()` 的深度序列化结果与未引入代码前一致，允许 trace ID/耗时等既有非确定字段除外。
2. `mode=shadow` 时，旧 reader 的 selected memory IDs、顺序、`excerpt`/正文、`supplemental_evidence`、拒绝原因、`estimated_tokens`、`temporal_answer` 和现有 `event_count` 逐字段一致。
3. 事件 worker 不更新 memory 的 `access_count`、`last_accessed`、salience、related、entities 或 belief state。
4. 事件层不得占用旧 `maxResults`、`maxTokens` 或补充证据预算。
5. 事件表不可用、迁移失败、worker 超时或 dead letter 均不得让旧 ingest/recall 失败；仅 `mode=read` 的事件 API 返回事件层错误。

实现上，旧 `RecallService` 不注入事件 storage，不添加事件 channel。新 `EventReader` 使用独立依赖和 trace 类型。未来如需混合 reader，必须引入显式版本化 API，而不是修改默认行为。

## 15. 开关、灰度与回滚

开关层级：全局构造配置 -> tenant allowlist -> user/space allowlist -> reader capability。任一上层为 off，下层不能绕过。

1. **Phase 0，schema only**：新增表和迁移，功能 off；验证启动、关闭和旧测试。
2. **Phase 1，shadow extract**：只写 observation，不归并；采样人工标注抽取质量。
3. **Phase 2，shadow resolve**：生成 projection 和统计 diff，不开放读取；做重放和乱序测试。
4. **Phase 3，独立 read API**：仅 allowlist 使用 `queryEvents/countEvents`；旧 reader 仍隔离。
5. **Phase 4，受控写操作**：开放 merge/split/correct/retract，先管理端后普通用户。

回滚顺序：立即关闭 reader capability -> mode 降为 shadow/off -> 停止 worker 取新 lease -> 等待/终止当前事件事务 -> 保留新增表供审计。因为旧 memory 无反向写入，回滚不需要恢复五层记忆。若 projection 版本有缺陷，切回上一 resolver projection；禁止在故障时临时修改事件行。

## 16. 通用反例

以下案例必须进入设计评审和测试，不得只覆盖“同一句话两次”的简单去重：

| 输入/场景 | 错误行为 | 期望行为 |
|---|---|---|
| 一条消息：“周一和周三各看了一次医生” | 合成一个事件 | 两个 occurrence；共享 series 关系 |
| 两条消息转述同一会议，一条来自用户、一条来自摘要 | 计为两次 | 两个 observation 归并为一次 event |
| “我计划去巴黎”后“最后没去” | 计一次已发生旅行 | plan/cancelled，不进入 confirmed 下界 |
| “我没有参加 A；我参加了 B” | 否定句也创建 A 事件 | A 是 contradict observation；B 是候选事件 |
| 同名“王伟”分别是医生和同事 | 按名字归并 | ambiguous/provisional，不能仅靠 alias merge |
| “午夜 12 点开会”，来源时区未知 | 按机器时区排序 | 保留未知时区，禁止跨区精确顺序 |
| 月精度事件与日精度事件重叠 | 自动归并 | 仅成为候选，需其他强特征 |
| 同一次购物分两笔支付 | 按支付记录算两次购物 | 支付是 part_of；是否两次购买由 occurrence 证据决定 |
| 每周例会连续四周 | 因标题相同全合并 | 四个 event，`same_series` 连接 |
| 先收到纠正消息，后收到原消息的延迟抽取 | 旧值覆盖新值 | 以全集确定性重算，迟到旧观测保留历史 |
| merge 后来源之一被删除 | 整个 event 消失或仍保留泄露字段 | 有独立来源则重算；仅由删除来源支持的字段/关系失效 |
| 两个可见性不同的消息描述同一事项 | 后台跨界合并 | 分区隔离，互不影响存在性和统计 |
| “开了三次会”但没有日期和可区分细节 | 强造三个精确事件 | 下界可为 1，上界最多 3 或开放；标 identity ambiguity |
| LLM 两次输出属性顺序不同 | 生成不同事件 | canonical JSON 与幂等键收敛 |
| worker 提交后崩溃、cursor 未确认 | 重试产生重复 event | 唯一键命中，重放无副作用 |
| split 与 correction 同时提交 | 后写静默覆盖 | 一个 CAS 成功，另一个 revision conflict |

## 17. 定量验收门槛

进入下一阶段前必须同时满足下列门槛；样本应覆盖中英文、否定、计划、重复、乱序、权限和删除，不得只用合成 happy path。

### 17.1 兼容性与隔离

- off 模式旧测试套件通过率 100%；新增前后的 reader golden 差异为 0。
- shadow 模式至少 10,000 次固定 corpus recall 中，selected IDs、顺序、正文、预算和现有 event count 的差异为 0。
- 10,000 个跨 tenant/user/visibility 对抗查询中，越权事件、关系、计数和来源 ID 暴露为 0。
- 事件 worker 故障注入下，旧 ingest/recall 成功率与 off 基线差异不超过 0.01 个百分点，P95 延迟增幅不超过 1%，同步写入额外 P95 不超过 2 ms（仅允许 outbox/水位成本）。

### 17.2 抽取与归并

- observation occurrence 抽取 precision >= 0.97，recall >= 0.95；计划/否定误晋升为 confirmed 的比例 <= 0.1%。
- 自动 merge precision >= 0.995；错误合并比漏合并代价更高。自动 merge recall >= 0.90，不足部分保持 candidate。
- 自动 split precision >= 0.99；任何未分配 observation 丢失率为 0。
- resolved entity 的错误绑定率 <= 0.2%；ambiguous 被自动绑定率为 0。
- 时间 precision/区间完全匹配率 >= 0.98；未知时区被机器时区填充率为 0。

### 17.3 重放、并发与恢复

- 同一 100,000 observation corpus 做 100 种随机到达顺序和 20 次随机崩溃恢复，最终 projection manifest hash 一致率 100%。
- 每个幂等写做 1,000 次重复投递，active observation、membership 和 operation 的重复数均为 0。
- merge/split/correct 并发压力下 lost update 为 0，revision conflict 可解释率 100%。
- 删除传播在 99.9% 情况下 60 秒内完成；tombstone 可见性切断 P99 <= 1 秒；传播后孤儿关系/统计贡献为 0。
- dead letter 或 cursor gap 存在时，统计错误声称 exact 的次数为 0。

### 17.4 统计

- 在人工标注 corpus 上，真实 occurrence 始终满足 `lower_bound <= truth <= upper_bound`；违反次数为 0。
- exact 结果准确率 100%；不能证明覆盖时错误返回 exact 0 的次数为 0。
- 权限收缩后，count 下界、上界、candidate IDs 和 excluded reason 均不泄露被收回分区信息。
- 同一 projection version 的分页与统计在并发新写入下保持快照一致，重复/遗漏 event ID 为 0。

## 18. 分期交付与评审出口

### Phase A：契约与存储

只加入内部类型、表、迁移、canonicalizer、operation log、namespace 约束和 off/shadow 开关。完成标准是旧 reader 零差异、迁移可回滚、表级隔离测试通过。

### Phase B：观测与确定性投影

加入 observation 抽取、受控词表、实体/时间规范化、候选与投影、重放工具。仅 shadow。完成标准是抽取/归并门槛和随机乱序 hash 门槛达标。

### Phase C：独立读取与统计

开放 allowlist 的 `queryEvents/countEvents`，加入权限、范围和上下界解释。完成标准是权限对抗、统计包络和快照一致性门槛达标。

### Phase D：人工纠错与删除传播

开放 merge/split/correct/retract、可逆操作和删除闭包。完成标准是并发 CAS、revert、burn 前逻辑删除、来源撤回传播门槛达标。

每一期的出口都要求：数据模型评审、隐私评审、迁移演练、故障注入、golden corpus 报告和回滚演练。任一门槛不达标，保持 shadow 或回退 off，不以“后续修复”为理由接入旧 reader。

## 19. 仍待决策的问题

1. archival 物理 burn 的产品合同、保留期和审计豁免尚未在当前 SDK 中实现；事件层只能先保证逻辑撤回与派生不可读。
2. 通用词表的治理方、领域扩展审核和版本发布节奏需确定。
3. `visibility_key` 的稳定编码应复用现有可见性规范化，但是否需要独立敏感级别而非布尔 `sensitive` 需隐私评审。
4. SQLite 单事务删除闭包的规模上限需压测；超过上限时采用 tombstone + 可恢复 saga。
5. 历史数据回填默认只应生成低置信 candidate observation，是否允许管理员提升为 confirmed 需产品决策。
6. 事件 API 是否属于 `UserMemory` 或独立 `EventStore` 门面需在公共 API 稳定性评审后决定；为避免误用，本文倾向独立门面。

在上述问题和验收门槛完成前，真实世界事件层应保持 **实验性部分实现、默认 off、仅受控 shadow、与旧 reader 隔离**；不得把 alpha.29 的候选投影、identity assessment 或显式可逆审计操作描述为生产级事件读取与自动归并能力。
