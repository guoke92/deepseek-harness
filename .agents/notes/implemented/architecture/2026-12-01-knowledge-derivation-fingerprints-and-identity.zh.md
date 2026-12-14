# Agent Note: 知识派生指纹与对象身份

Status: implemented

[English](2026-12-01-knowledge-derivation-fingerprints-and-identity.md) | 中文

## Problem

抽取与编译两段靠 `material.status` 和 `refreshKind` 标记判断该重做什么。`status` 记录的是「这段派生跑过一次」，不是「它仍然对得上输入」：一条原料可以停在 `decided`，而它的关系判定、列角色、乃至整页正文早已变了。唯一的修复路径是「重新采集」和「开提议」，于是陈旧的抽取看不见，陈旧的页面继续被服务。

由此有三个具体故障。`stage` 不存在，选择器无法表达「抽取是新的、页面不是」。迁移表里 `decided` 是终态，所以一旦原料能被重新选中，`projectTechnical` 会在成功路径（`transition(id, 'decided')`）和 `catch`（`transition(id, 'failed')`）各抛一次，冲掉整批。派生行指向不存在的身份：443 条 `enum_member` 与 500 条 `biz_label` 命中引用的对象从未写入，页面也不带任何指向其所描述对象的字段。

已有的两个指纹承担不了这件事。`structureHash` 覆盖表、列类型、主键、索引和声明的外键。脚手架还读 `column.role`、`column.dictionary` 与 `evidence.relations`，三者都不在任何哈希里：关系判定从 `review` 变成 `accepted` 会多出一个节点和一条边，而现有三个哈希全都不动。

## Decision

派生由输入驱动，不由记录的状态驱动。

1. **两条指纹，各是所在函数真实输入的哈希。** `extractFp` 哈希 `extractScaffoldInputs(material)`——`buildExtractScaffoldDelta` 实际读到的每个字段的规范化投影，含作为锚点的断言 key 与「已采纳或待审」的关系判定，顺序固定。`pageFp` 哈希 `renderDbTable(evidence)`，也就是将被写入的正文。画像变化只动 `pageFp`，`extractFp` 不变；关系判定与断言 key 变化动 `extractFp`。
2. **`stage()` 是选择器。** `failed` / `needs-extract` / `needs-project` / `needs-pages` / `settled`。`status` 只留给面板读。`refreshKind` 删除；它想表达的「抽取没变、页面变了」由 `stage()` 推出。
3. **旧包只盖章一次。** 没有 `artifacts.extract.fp` 的原料，允许用旧 `extractHash` 判为新鲜，随即盖上当前 `extractFp`；此后只比 `fp`。这样既有知识库不被整库重挖，关系判定变化也不会永远看不见。
4. **`decided` 可重新打开。** 迁移表接受 `decided → captured | failed | decided`。`decided → decided` 是成功路径的同态重写，`decided → failed` 是失败路径，且要如实写下而不是吞掉。`failed → decided` 仍然非法：失败的原料先回到 `captured`。
5. **`canonical` 是唯一的身份注册表。** 检索命中的 `objectId` 必须已存在，否则该命中改为一条 `dangling_hit` 覆盖缺口。页面在写入前解析 `subjectId`，策略要求出页却解析不到时拒绝写入。写成后回填 `canonical.refs.pageSlug`。术语命中拥有自己的 `kind: 'term'` 对象，不再借列的identity。
6. **每套词表一个换算点。** 契约里的 `retrievalCaliber` 把对象 `CALIBERS` 折叠成三值检索口径；`DATASOURCE_TYPES` 只有一份定义；抽取节点与边的字段来自同一张表，同时生成工具的 JSON Schema 与校验器。
7. **完成看终态，判定范围是本轮。** `settleRound` 要求本轮每条原料已封印、抽取与输入一致、结论完整；编译另需真实落地的写入——取自表自己推进的计数，而不是调用方自报的数字。本轮涉及哪些原料、写盘基线是多少，都在轮次开始时记在任务上，因此库里别处的原料不会拖累这一轮，后一轮也不会被记上前面那轮的写入。`wiki_pipeline_finish` 在判据不成立时拒绝 `done`。
8. **写入落地后才报成功。** `applyDecision`、`promoteDraft`、`revertTo`、`writePageTrace` 与日志在单写者队列内依次等待；页面写入抛错返回 `rejected`；日志键取自单调序号，不再依赖队列可见的 `size`。

抽取过期的原料不做投影。投影改变不了抽取指纹，硬投会用一份已被取代的抽取发布页面，然后每轮重新入选却永远不收敛。`needs-extract` 等待重新深挖；每一次抽取写入（脚手架、提交、封印、解封）都盖上自己那一代的 `fp` 与产物哈希，投影因此比对的是真实存在的 bundle。

指纹只由产出它的那次抽取写入产生。投影绝不为一份它没有核对过的包补指纹——补出来的指纹会直接关掉陈旧判定：一条只有 `projection`、没有 `extract` 组的原料报 `needs-extract`，而不是每轮重新投影。给旧包盖章用与保留相同的判据——包必须仍然对得上当前证据——因此按早先判定建的包会保持陈旧，而不是被判为当前；`stampLegacyExtract` 没有核对函数时拒绝盖章，而不是未经核对就写。

重复采集是否保留旧抽取，按抽取输入判断，不按正文是否变化判断。关系判定落在 `evidence` 与 `assertions` 里，而 `contentHash`、`structureHash`、`profileHash` 三者都不动，所以「正文相同」的重新采集仍必须写入新证据并丢弃已被取代的包；否则下一次编译会把当前 `fp` 盖到旧节点上，缺掉的端点节点再也回不来。正文或结构变化时无条件丢弃；`no_model` 脚手架封印一律作废；模型封印只在其锚点仍能落到当前断言上时保留。脚手架节点无论旁边有没有模型节点都要按当前证据重算：判定变化只改 `support`，不动节点 id、也不动锚点 key，若只信锚点、跳过这一半比对，一份按 `review` 建的包就会被当成 `accepted` 的当前包。没有 `origin` 的包（字段出现之前写入的）按 `scaffold:` id 前缀认回，而不是整份跳过——兼容盖章本来就是为这些包准备的。比对覆盖节点与边的集合、以及每条边的 `support`，不含 `confidence`：调高置信度是合法的抽取产出，不该作废整包。完全不含脚手架节点的包只用锚点核对。脚手架的跳过判断用同一条判据，因此陈旧封印挡不住重建。

关系与 lead 产出整批校验：一个不合规的节点或边会让整批被拒并回传逐条原因，而不是被过滤掉。`origin` 由写入方盖章——脚手架构建器盖 `scaffold`，`commitExtractDelta` 盖 `model` 并覆盖调用方送来的任何值——因为模型可能用 `scaffold:` 作 id 提交节点，前缀不可信。

## Alternatives considered

- **保留 `status` 与 `refreshKind`，再加第三个标记。** 拒绝：每个标记都是「过去某次运行」的事实，每新增一种派生就要再加一个。哈希输入对任何派生都能回答「现在还对不对」。
- **手工挑选「哪些字段算结构」再哈希。** 拒绝：第一版就漏了 `column.role`、`column.dictionary` 和关系判定，而这正是它要抓的漂移。对函数的真实输入做投影，是消费方改变后仍然正确的唯一写法。
- **为 `artifacts` 升 `WIKI_DOMAIN_VERSION`。** 拒绝：`materialRecord` 与 `pageRecord` 是 `.passthrough()`，`validateRawMaterial` 不检查新字段，旧行照读；升版本只会造出一个背后空无一物的迁移边界。
- **让 `extractFp` 在旧哈希匹配时长期回落。** 拒绝：旧哈希不含关系判定，判定变化后它依然匹配，于是一个已经变了的包会被永远当成新鲜，什么也修不好。
- **让 `biz_label` 命中直接指向列并标为 accepted。** 拒绝：命中口径会与 `observed` 的对象口径矛盾，并丢掉「术语待印证」这一区分。
- **静默丢弃不合规的抽取节点。** 拒绝：176 个提交节点与 75 条边变成零增量、且 lead 收不到任何可据以纠正的错误，就是这么来的。

## Consequences

- 原料可以只重投影而不重新采集；纯画像刷新会用新行数重新发布页面，抽取指纹不动。
- 新增第 24 个工具 `wiki_extract_unseal`。只在需要向模型自己封印过的包追加时用到；采集路径遇到新输入会清空 bundle，因此陈旧抽取会重新脚手架，无需解封。
- 脚手架封印是占位：`commitExtractDelta` 允许 lead 在其后继续提交，只拦「既无 `no_model` 弃权、也无 `model` 节点」的封印。
- 升级后第一次编译会给 28 个旧包盖章，并发布 9 张 `decided` 却没有页面的表；第二次编译不再产生决策。
- 既有行保留自身缺口：悬空命中与悬空 grounding 变成覆盖项，`backfillIdentity` 先报告将写什么再写。
- `renderDbTable` 仍从原料证据里选关系，因此拒绝一条关系会让它退出检索，但不会从已发布页面消失。

## Required verification

- `local-plugins/contracts`、`local-plugins/datasource`、`local-plugins/wiki` 下的 `node --test`。
- 指纹验收：纯画像刷新改变正文且 `extractFp` 不变；关系判定从 `review` 到 `accepted` 会改变 `extractFp` 并使已封印的包过期；断言 key 漂移改变 `extractFp`；每一次抽取写入后 `artifacts.extract.hash` 都等于 bundle 的产物哈希。
- 完成验收：投影过原料的一轮按真实写入判为 `ok`；同一基线再判一次报告没有写入；库外原料不会让本轮失败，而本轮内的未封印原料会让它失败；没有 `materialIds` 的一轮报告没有可判定的原料。
- 重新采集验收：经采集写入的关系判定变化会落到 `evidence`、丢弃已被取代的包，并让重建的脚手架跟随新判定；正文变化无条件丢弃；锚点仍可解析的模型封印保留；`no_model` 封印一律不保留。
- 迁移验收：已是 `decided` 的原料可重投影而不抛错；重投影失败时记下 `failed` 与原因。
- 收敛验收：脚手架、lead 提交、封印，然后连续两次编译——第一次产出决策，第二次报告零决策且页面版本不变。
- 身份验收：`required` 策略下解析不到 subject 的页面被拒绝而不是发布；解析成功时页面带 `subjectId` 并回填 `refs.pageSlug`。解析走编译器自己的 slug 表，因此带 `_2` 去重后缀、或被长度上限截断的 slug 同样能解析。
- 拒绝验收：不合规的节点、边、自身合并、跨库合并、或指向不存在对象的 grounding 都会带原因失败，且 `canonical` 不变。
- 追加幂等：把已带 `## 抽取` 的正文再次送进 `appendExtractSection`，该节仍只有一个。
- 日志键：在既有最大键之后连续追加 70 行，得到 70 个互不相同的连续键。
- `pnpm run typecheck`。

本决策扩展 [知识深挖多轮与印证编译](../../implemented/architecture/2026-11-10-knowledge-extract-corroborate-rounds.zh.md) 确立的运行时；两段面板流水线及其 preset 不变。
