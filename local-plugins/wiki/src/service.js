/**
 * wiki 宿主服务：把纯函数层接到 storage domain，写入串行化，并对外暴露读模型与决策入口。
 */
import { randomBytes } from 'node:crypto'
import { createSerialQueue } from './queue.js'
import { createWikiStore } from './store.js'
import { createMaterialStore } from './materials-store.js'
import { applyDecision, promoteDraft, revertTo } from './apply.js'
import { graphOverview, graphExpand, deadLinks } from './links.js'
import { runDecisionBatch } from './pipeline.js'
import { resolveKnowledge } from './project.js'
import { buildEvidenceBrief } from './extract-rounds.js'
import {
  applyJudgements, commitExtractDelta, noteNoModelCoverage,
  projectTechnical as runProjectTechnical, sealExtractBundle, sealNoModelExtract,
} from './pipeline-ops.js'
import { buildScaffoldedExtractBundle } from './extract-scaffold.js'
import { mergeSpans, recordedMaterialSpans, recordedPageSpans } from './trace.js'
import './db-compiler.js'
import './deposit-compiler.js'
import './code-compiler.js'
import './doc-compiler.js'

const TABLE_REF = /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+){0,2}$/

/**
 * 采集使用的表。显式非空列表优先，其次是知识库自己的范围，再次是数据源默认范围。
 * 都没有时返回 null，表示采集连接默认库的全部表。
 * @param {{scopes?: Record<string, {tables?: string[]}>}|null|undefined} base
 * @param {number|string} datasourceId
 * @param {string[]|null|undefined} override
 * @param {string[]|null|undefined} [fallback]
 * @returns {string[]|null}
 */
export function collectTables(base, datasourceId, override, fallback) {
  if (Array.isArray(override) && override.length > 0) return override
  const scoped = base?.scopes?.[String(Number(datasourceId))]?.tables
  if (scoped?.length) return scoped
  return Array.isArray(fallback) && fallback.length > 0 ? fallback : null
}

/** 把 storage domain 的 table 包成 store 需要的 get/put/entries/size 形状。 */

const COLLECT_STATES = new Set(['done', 'partial', 'failed', 'cancelled'])

function normalizeCollects(value) {
  if (!value || typeof value !== 'object') return {}
  const out = {}
  for (const [key, row] of Object.entries(value)) {
    if (!/^\d+$/.test(key) || !COLLECT_STATES.has(row?.state)) continue
    out[key] = {
      state: row.state,
      error: typeof row.error === 'string' && row.error ? row.error.slice(0, 300) : null,
      finishedAt: typeof row.finishedAt === 'string' ? row.finishedAt : null,
    }
  }
  return out
}

function normalizeScopes(value) {
  if (!value || typeof value !== 'object') return {}
  const out = {}
  for (const [key, scope] of Object.entries(value)) {
    if (!/^\d+$/.test(key)) continue
    const tables = [...new Set((scope?.tables ?? []).map(String))].filter((table) => TABLE_REF.test(table))
    if (tables.length > 0) out[key] = { tables }
  }
  return out
}

function tableAdapter(table) {
  let cached = null
  const load = () => {
    if (!cached) cached = new Map([...table.entries()])
    return cached
  }
  return {
    get: (k) => table.get(k),
    put: async (k, v) => { await table.put(k, v); load().set(k, v) },
    delete: async (k) => { load().delete(k); return table.delete(k) },
    deleteMany: async (keys) => {
      const unique = [...new Set(keys)]
      if (typeof table.deleteMany === 'function') {
        const removed = await table.deleteMany(unique)
        for (const key of unique) load().delete(key)
        return removed
      }
      let removed = 0
      for (const key of unique) {
        load().delete(key)
        if (await table.delete(key)) removed++
      }
      return removed
    },
    entries: () => [...table.entries()],
    get size() { return [...table.entries()].length },
  }
}

/**
 * 审核结果回写关联技术对象与检索命中的 caliber。
 * accepted：升为 accepted；rejected：保持 proposed，并在 canonical 上记 reviewStatus。
 * @param {{canonical: ReturnType<typeof tableAdapter>, retrieval: ReturnType<typeof tableAdapter>}} tables
 * @param {string} objectId
 * @param {string|undefined} knowledgeBaseId
 * @param {'accepted'|'rejected'} status
 */
async function syncAssociationCaliber(tables, objectId, knowledgeBaseId, status) {
  if (!objectId || !knowledgeBaseId) return
  const obj = tables.canonical.get(objectId)
  if (obj && obj.knowledgeBaseId === knowledgeBaseId) {
    const next = { ...obj }
    if (status === 'accepted') {
      next.caliber = 'accepted'
      if (next.identity && typeof next.identity === 'object') {
        next.identity = { ...next.identity, verdict: 'accepted' }
      }
      if (next.reviewStatus) delete next.reviewStatus
    } else {
      next.reviewStatus = 'rejected'
    }
    await tables.canonical.put(objectId, next)
  }
  const hitId = `hit:${objectId}`
  const hit = tables.retrieval.get(hitId)
  if (hit && hit.knowledgeBaseId === knowledgeBaseId) {
    await tables.retrieval.put(hitId, {
      ...hit,
      caliber: status === 'accepted' ? 'accepted' : hit.caliber,
    })
  }
}

function materialAdapter(table) {
  return {
    get: (id) => table.get(String(id)),
    list: () => [...table.entries()].map(([, value]) => value),
    insert: (record) => table.put(String(record.id), record),
    update: async (id, mutate) => {
      const next = mutate(table.get(String(id)))
      await table.put(String(id), next)
      return next
    },
    delete: (id) => table.delete(String(id)),
  }
}

/**
 * @param {{domain: object, now?: () => string}} deps
 */
export function createWikiService({ domain, now = () => new Date().toISOString() }) {
  const queue = createSerialQueue()
  const materials = createMaterialStore({ table: materialAdapter(domain.table('materials')), now })
  const basesTable = tableAdapter(domain.table('bases'))
  const pagesTable = tableAdapter(domain.table('pages'))
  const proposalsTable = tableAdapter(domain.table('proposals'))
  const revisionsTable = tableAdapter(domain.table('revisions'))
  const logTable = tableAdapter(domain.table('log'))
  const store = createWikiStore({
    pages: pagesTable,
    proposals: proposalsTable,
    revisions: revisionsTable,
    logTable,
    now,
  })
  const canonical = tableAdapter(domain.table('canonical'))
  const retrieval = tableAdapter(domain.table('retrieval'))
  const coverage = tableAdapter(domain.table('coverage'))
  const projectTables = { canonical, retrieval, coverage, proposals: store.proposals }
  const env = { pages: store.pages, proposals: store.proposals, revisions: store.revisions, log: store.log, now }

  /**
   * 合并页面加工 span。调用方已在 service 队列内，这里不再入队。
   * @param {string} slug
   * @param {string} knowledgeBaseId
   * @param {object[]} spans
   */
  function writePageTrace(slug, knowledgeBaseId, spans) {
    const page = store.pages.get(slug, knowledgeBaseId)
    if (!page || !spans?.length) return null
    store.pages.put(slug, { ...page, processingTrace: mergeSpans(page.processingTrace, spans) })
    return store.pages.get(slug, knowledgeBaseId)
  }
  const scoped = (rows, knowledgeBaseId) => knowledgeBaseId ? rows.filter((row) => row.knowledgeBaseId === knowledgeBaseId) : rows
  const listBases = () => basesTable.entries().map(([, value]) => value).sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1))

  /**
   * 删除知识库附属数据：原料、页面、提议、修订、canonical、retrieval、coverage。
   * 日志没有知识库字段；最后一个知识库删除时再整表清掉。
   * @param {string} knowledgeBaseId
   * @param {Set<number>} [copyIds] 这个库绑定的数据源副本。没有知识库字段、但来自这些副本的原料一并删除。
   */
  async function purgeKnowledgeBaseData(knowledgeBaseId, copyIds = new Set()) {
    const warnings = []
    const step = async (run) => {
      try {
        await run()
      } catch (err) {
        warnings.push(String(err?.message ?? err))
      }
    }
    const ownedKey = `${knowledgeBaseId}\0`
    const materialIds = materials.list().filter((row) => (
      row.knowledgeBaseId === knowledgeBaseId
      || (!row.knowledgeBaseId && copyIds.has(Number(row.datasourceId)))
    )).map((row) => row.id)
    await step(() => materials.removeMany(materialIds))
    await step(() => pagesTable.deleteMany([...pagesTable.entries()].filter(([key, page]) => page?.knowledgeBaseId === knowledgeBaseId || String(key).startsWith(ownedKey)).map(([key]) => key)))
    await step(() => proposalsTable.deleteMany([...proposalsTable.entries()].filter(([, row]) => row?.knowledgeBaseId === knowledgeBaseId).map(([key]) => key)))
    await step(() => revisionsTable.deleteMany([...revisionsTable.entries()].filter(([key, row]) => row?.knowledgeBaseId === knowledgeBaseId || String(key).startsWith(ownedKey)).map(([key]) => key)))
    await step(() => canonical.deleteMany([...canonical.entries()].filter(([, row]) => row?.knowledgeBaseId === knowledgeBaseId).map(([key]) => key)))
    await step(() => retrieval.deleteMany([...retrieval.entries()].filter(([, row]) => row?.knowledgeBaseId === knowledgeBaseId).map(([key]) => key)))
    if (coverage.get(knowledgeBaseId)) await step(() => coverage.delete(knowledgeBaseId))
    return warnings
  }

  /**
   * 启动时删掉没有归属，或归属已不存在的知识库的附属行。
   * 不把这些行收进新的知识库。没有知识库时连日志一起清掉。
   * @returns {Promise<{pages: number, proposals: number, materials: number, canonical: number, retrieval: number, coverage: number, revisions: number, logs: number}>}
   */
  async function reconcileOrphans() {
    const baseIds = new Set(listBases().map((base) => base.id))
    const orphan = (kb) => !kb || !baseIds.has(kb)
    const counts = { pages: 0, proposals: 0, materials: 0, canonical: 0, retrieval: 0, coverage: 0, revisions: 0, logs: 0 }
    for (const item of materials.list().filter((row) => orphan(row.knowledgeBaseId))) {
      await materials.remove(item.id)
      counts.materials++
    }
    for (const [key, page] of pagesTable.entries()) {
      if (!orphan(page?.knowledgeBaseId)) continue
      await pagesTable.delete(key)
      counts.pages++
    }
    for (const [key, proposal] of proposalsTable.entries()) {
      if (!orphan(proposal?.knowledgeBaseId)) continue
      await proposalsTable.delete(key)
      counts.proposals++
    }
    for (const [key, revision] of revisionsTable.entries()) {
      if (!orphan(revision?.knowledgeBaseId)) continue
      await revisionsTable.delete(key)
      counts.revisions++
    }
    for (const [key, row] of canonical.entries()) {
      if (!orphan(row?.knowledgeBaseId)) continue
      await canonical.delete(key)
      counts.canonical++
    }
    for (const [key, row] of retrieval.entries()) {
      if (!orphan(row?.knowledgeBaseId)) continue
      await retrieval.delete(key)
      counts.retrieval++
    }
    for (const [key, row] of coverage.entries()) {
      const kb = row?.knowledgeBaseId ?? key
      if (!orphan(kb)) continue
      await coverage.delete(key)
      counts.coverage++
    }
    if (baseIds.size === 0) {
      const keys = logTable.entries().map(([key]) => key)
      if (keys.length > 0) await logTable.deleteMany(keys)
      counts.logs = keys.length
    }
    return counts
  }

  /**
   * 解除绑定：删掉这个副本在本库的原料，以及只引用这些原料的页面、提议和修订。
   * 数据源副本本身由入口在返回后删除。模板不在这里处理。
   * @param {string} id
   * @param {number|string} datasourceId
   */
  async function dropBoundDatasource(id, datasourceId) {
    const current = basesTable.get(id)
    if (!current) throw new Error(`knowledge base ${id} not found`)
    const nextId = Number(datasourceId)
    const gone = materials.list().filter((row) => row.knowledgeBaseId === id && Number(row.datasourceId) === nextId)
    const goneIds = new Set(gone.map((row) => row.id))
    if (goneIds.size > 0) await materials.removeMany([...goneIds])
    const removedSlugs = new Set()
    const pageKeys = []
    for (const [key, page] of pagesTable.entries()) {
      if (page?.knowledgeBaseId !== id) continue
      const sources = [
        ...(Array.isArray(page.published?.sources) ? page.published.sources : []),
        ...(Array.isArray(page.draft?.sources) ? page.draft.sources : []),
      ]
      if (sources.length === 0 || !sources.every((source) => goneIds.has(source))) continue
      pageKeys.push(key)
      removedSlugs.add(page.slug)
    }
    if (pageKeys.length > 0) await pagesTable.deleteMany(pageKeys)
    const proposalKeys = [...proposalsTable.entries()].filter(([, row]) => row?.knowledgeBaseId === id && removedSlugs.has(row.slug)).map(([key]) => key)
    if (proposalKeys.length > 0) await proposalsTable.deleteMany(proposalKeys)
    const revisionKeys = [...revisionsTable.entries()].filter(([, row]) => row?.knowledgeBaseId === id && removedSlugs.has(row.slug)).map(([key]) => key)
    if (revisionKeys.length > 0) await revisionsTable.deleteMany(revisionKeys)
    const scopes = { ...(current.scopes ?? {}) }
    const collects = { ...(current.collects ?? {}) }
    delete scopes[String(nextId)]
    delete collects[String(nextId)]
    return putBase({ datasourceIds: current.datasourceIds.filter((item) => item !== nextId), scopes, collects }, current)
  }
  const ownFlag = (input, current, key) => (
    input != null && Object.prototype.hasOwnProperty.call(input, key) ? input[key] === true : current?.[key] === true
  )
  async function putBase(input, current) {
    const name = String(input?.name ?? current?.name ?? '').trim()
    if (!name || name.length > 80) throw new Error('name is required')
    const description = String(input?.description ?? current?.description ?? '').trim()
    if (description.length > 300) throw new Error('description is too long')
    const datasourceIds = [...new Set((input?.datasourceIds ?? current?.datasourceIds ?? []).map(Number))]
      .filter((id) => Number.isInteger(id) && id > 0)
    const scopes = normalizeScopes(input?.scopes ?? current?.scopes ?? {})
    const collects = normalizeCollects(input?.collects ?? current?.collects ?? {})
    const at = now()
    const record = {
      schemaVersion: 1,
      id: current?.id ?? `kb_${randomBytes(6).toString('hex')}`,
      name,
      description,
      datasourceIds,
      scopes,
      collects,
      createdAt: current?.createdAt ?? at,
      updatedAt: at,
      ...(ownFlag(input, current, 'isDefault') ? { isDefault: true } : {}),
      ...(ownFlag(input, current, 'focused') ? { focused: true } : {}),
    }
    await basesTable.put(record.id, record)
    return record
  }
  async function replaceFlag(id, key) {
    const all = listBases()
    const current = all.find((item) => item.id === id)
    if (!current) throw new Error(`knowledge base ${id} not found`)
    let chosen = current
    for (const base of all) {
      const next = base.id === id
      if ((base[key] === true) === next) {
        if (next) chosen = base
        continue
      }
      const saved = await putBase({ [key]: next }, base)
      if (next) chosen = saved
    }
    return chosen
  }
  return {
    store,
    materials,
    /** 一条决策的落地（单写者）。evidenceRefs 必须指向已入库原料。 */
    decide(decision, { source = 'pipeline', decisionId = `dec_${Date.now()}`, knowledgeBaseId } = {}) {
      return queue.run(async () => {
        const refs = Array.isArray(decision?.evidenceRefs) ? decision.evidenceRefs : []
        const missing = refs.filter((id) => !materials.get(id))
        if (missing.length > 0) {
          return { outcome: 'rejected', slug: decision?.slug, reason: `unknown evidence refs: ${missing.join(', ')}` }
        }
        const bound = knowledgeBaseId ? { ...env, knowledgeBaseId } : env
        return applyDecision(decision, { ...bound, source, decisionId })
      })
    },
    /** 追加一批原料（数据源剖析或问数沉淀）。 */
    async captureAll(inputs) {
      let captured = 0
      let reused = 0
      const ids = []
      for (const input of inputs) {
        const result = await materials.capture(input)
        ids.push(result.id)
        if (result.created) captured++
        else reused++
      }
      return { captured, reused, ids }
    },
    /** 对一批原料运行决策流水线（decide 由调用方注入，通常是模型结构化输出）。 */
    decideMaterials(batch, opts) {
      return queue.run(async () => runDecisionBatch(batch, { ...opts, env }))
    },
    /**
     * 确定性技术投影（规则页 + tech/retrieval）。业务印证由 wiki-compile lead / wiki_corroborate_apply 完成。
     * @param {{knowledgeBaseId?: string, materialId?: string, signal?: AbortSignal}} [opts]
     */
    async compile(opts = {}) {
      const knowledgeBaseId = opts.knowledgeBaseId
      const projected = await this.projectTechnical({
        knowledgeBaseId,
        materialId: opts.materialId,
        signal: opts.signal,
      })
      const skipped = materials.list().filter((item) => (
        (!knowledgeBaseId || item.knowledgeBaseId === knowledgeBaseId) && item.status === 'captured'
      )).length
      return {
        ...projected,
        skipped,
        status: projected.decided ? 'complete' : 'done_partial',
      }
    },
    /** 证据简报（模型深挖输入，不含旁路写库）。 */
    evidenceBrief(materialId) {
      const material = materials.get(materialId)
      if (!material) throw new Error(`material ${materialId} not found`)
      return buildEvidenceBrief(material)
    },
    /** 提交 extract 增量（契约校验后写入）。 */
    commitExtract(materialId, delta) {
      return queue.run(async () => {
        const material = materials.get(materialId)
        if (!material) throw new Error(`material ${materialId} not found`)
        const { bundle, addedNodes, addedLinks } = commitExtractDelta(material, delta ?? {})
        await materials.setExtractBundle(materialId, bundle)
        return { materialId, addedNodes, addedLinks, nodes: bundle.nodes.length, links: bundle.links.length }
      })
    },
    /** 封印 extractBundle。 */
    sealExtract(materialId, completeness) {
      return queue.run(async () => {
        const material = materials.get(materialId)
        if (!material) throw new Error(`material ${materialId} not found`)
        const bundle = completeness
          ? sealExtractBundle(material, completeness)
          : sealNoModelExtract(material)
        await materials.setExtractBundle(materialId, bundle)
        return { materialId, sealed: true, completeness: bundle.completeness }
      })
    },
    /**
     * 对原料写入规则 extract 脚手架并封印（跳过已有非 no_model 封印）。
     * @param {string[]} materialIds
     */
    scaffoldExtract(materialIds) {
      return queue.run(async () => {
        const sealed = []
        const skipped = []
        for (const id of materialIds ?? []) {
          const material = materials.get(id)
          if (!material) continue
          const bundle = buildScaffoldedExtractBundle(material)
          if (!bundle) {
            skipped.push(id)
            continue
          }
          await materials.setExtractBundle(id, bundle)
          sealed.push(id)
        }
        return { sealed, skipped }
      })
    },
    /**
     * 仅规则页 + 技术投影（编译 lead 的确定性段）。
     * @param {{knowledgeBaseId: string, materialId?: string, signal?: AbortSignal}} opts
     */
    projectTechnical(opts) {
      return queue.run(async () => runProjectTechnical({
        materials,
        projectTables,
        page: (slug, knowledgeBaseId) => store.pages.get(slug, knowledgeBaseId) ?? null,
        proposals: (knowledgeBaseId) => scoped(store.proposals.list(), knowledgeBaseId),
        env,
        recordPageTrace: writePageTrace,
      }, opts))
    },
    /**
     * 应用 CompileJudgement 列表（契约拒写）。
     * @param {string} knowledgeBaseId
     * @param {object[]} judgements
     */
    applyJudgements(knowledgeBaseId, judgements) {
      return queue.run(async () => applyJudgements(projectTables, knowledgeBaseId, judgements))
    },
    /**
     * 记录无模型覆盖缺口。
     * @param {string} knowledgeBaseId
     * @param {string} [detail]
     */
    noteNoModel(knowledgeBaseId, detail) {
      return queue.run(async () => {
        await noteNoModelCoverage(
          projectTables,
          knowledgeBaseId,
          detail || 'model unavailable; technical projection only',
        )
        return { ok: true }
      })
    },
    promote(slug, knowledgeBaseId) {
      const bound = knowledgeBaseId ? { ...env, knowledgeBaseId } : env
      return queue.run(async () => promoteDraft(slug, bound))
    },
    revert(slug, version, knowledgeBaseId) {
      const bound = knowledgeBaseId ? { ...env, knowledgeBaseId } : env
      return queue.run(async () => revertTo(slug, version, bound))
    },
    /**
     * 处理提议。接受带 publish 的 review 会落页，并按 objectId 把 canonical/retrieval 的 caliber 升为 accepted。
     * 拒绝不改页面；关联对象保持 proposed，并记 reviewStatus=rejected。
     */
    resolveProposal(id, status) {
      return queue.run(async () => {
        if (!['accepted', 'rejected'].includes(status)) throw new Error('status must be accepted or rejected')
        const cur = store.proposals.get(id)
        if (!cur) throw new Error(`proposal ${id} not found`)
        if (status === 'accepted' && cur.kind === 'review' && cur.publish) {
          const exists = Boolean(store.pages.get(cur.publish.slug, cur.knowledgeBaseId))
          const result = applyDecision({
            ...cur.publish,
            action: exists ? 'update' : (cur.publish.action || 'new'),
          }, { ...env, knowledgeBaseId: cur.knowledgeBaseId, decisionId: cur.decisionId, source: 'user' })
          if (result.outcome === 'rejected') throw new Error(result.reason || 'review could not be published')
        }
        if (cur.kind === 'review' && typeof cur.objectId === 'string' && cur.objectId) {
          await syncAssociationCaliber(projectTables, cur.objectId, cur.knowledgeBaseId, status)
        }
        store.proposals.set(id, { status })
        return store.proposals.get(id)
      })
    },
    pages: (knowledgeBaseId) => scoped(store.pages.list(), knowledgeBaseId),
    /**
     * 采集后写入原料链路。lead 为空时只记证据推导；传入 lead 时覆盖模型深挖 span。
     * @param {string[]} materialIds
     * @param {object|null} lead
     * @param {{startedAt?: string, finishedAt?: string}} [window]
     */
    recordCollectTrace(materialIds, lead, window = {}) {
      return queue.run(async () => {
        const written = []
        for (const id of materialIds ?? []) {
          const material = materials.get(id)
          if (!material) continue
          await materials.recordTrace(id, recordedMaterialSpans(material, { ...window, lead }))
          written.push(id)
        }
        return { written }
      })
    },
    /**
     * 编译 lead 结束后，把印证结果写到本次投影过的页面上。
     * @param {string} knowledgeBaseId
     * @param {{outcomes?: {pages?: string[]}[]}} projected
     * @param {object|null} lead
     * @param {{startedAt?: string, finishedAt?: string}} [window]
     */
    noteCompileLead(knowledgeBaseId, projected, lead, window = {}) {
      return queue.run(async () => {
        const slugs = new Set()
        for (const outcome of projected?.outcomes ?? []) {
          for (const slug of outcome.pages ?? []) slugs.add(slug)
        }
        for (const slug of slugs) {
          const page = store.pages.get(slug, knowledgeBaseId)
          if (!page) continue
          writePageTrace(slug, knowledgeBaseId, recordedPageSpans(page, null, { ...window, lead, outcome: page.status }).filter((span) => span.name === 'compile.lead' || span.id === `compile:${slug}`))
        }
        return { pages: slugs.size }
      })
    },
    page: (slug, knowledgeBaseId) => store.pages.get(slug, knowledgeBaseId) ?? null,
    proposals: (knowledgeBaseId) => scoped(store.proposals.list(), knowledgeBaseId),
    listMaterials: (knowledgeBaseId) => scoped(materials.list(), knowledgeBaseId),
    removeMaterial: (id) => materials.remove(id),
    async clearMaterials(knowledgeBaseId) {
      const ids = scoped(materials.list(), knowledgeBaseId).map((item) => item.id)
      for (const id of ids) await materials.remove(id)
      return { removed: ids.length }
    },
    revisions: (slug) => store.revisions.list(slug),
    outline: (knowledgeBaseId) => scoped(store.pages.list(), knowledgeBaseId)
      .filter((p) => p.status !== 'archived')
      .map((p) => `- [[${p.slug}]] ${p.title}（${p.pageType}，${p.status}，v${p.version}）`)
      .join('\n'),
    search(query, { limit = 8, includeDrafts = true, knowledgeBaseId } = {}) {
      const terms = String(query ?? '').toLowerCase().split(/\s+/).filter(Boolean)
      const hits = scoped(store.pages.list(), knowledgeBaseId).map((p) => {
        const text = `${p.title}\n${p.published?.body ?? ''}\n${includeDrafts ? (p.draft?.body ?? '') : ''}`.toLowerCase()
        const score = terms.reduce((n, t) => n + (text.includes(t) ? 1 : 0), 0)
        return { slug: p.slug, title: p.title, status: p.status, score }
      })
      return hits.filter((h) => h.score > 0).sort((a, b) => b.score - a.score).slice(0, limit)
    },
    /**
     * 知识体系检索：打 RetrievalView（字段/术语/取值/关联/问法…），不是整页词面。
     * @param {string} query
     * @param {{limit?: number, knowledgeBaseId?: string, includeDrafts?: boolean, facets?: string[]}} [opts]
     */
    resolve(query, { limit = 8, knowledgeBaseId, includeDrafts = true, facets } = {}) {
      const baseId = knowledgeBaseId || this.resolveBase().id
      return resolveKnowledge(projectTables, baseId, query, { limit, includeDrafts, facets })
    },
    coverage(knowledgeBaseId) {
      const baseId = knowledgeBaseId || this.resolveBase().id
      return coverage.get(baseId) ?? { knowledgeBaseId: baseId, generation: 0, items: [], stats: {} }
    },
    canonicalObject(id) {
      return canonical.get(id) ?? null
    },
    listCanonical(knowledgeBaseId) {
      const baseId = knowledgeBaseId || this.resolveBase()?.id
      return canonical.entries().map(([, row]) => row).filter((row) => !baseId || row.knowledgeBaseId === baseId)
    },
    graph: (opts = {}) => graphOverview(store.pages.list(), opts),
    expand: (center, opts = {}) => graphExpand(scoped(store.pages.list(), opts.knowledgeBaseId), center, opts),
    lint: () => ({ deadLinks: deadLinks(store.pages.list()) }),
    bases: {
      list: listBases,
      get: (id) => basesTable.get(id),
      create: (input) => queue.run(async () => {
        const existing = listBases()
        const flags = {}
        if (!existing.some((item) => item.isDefault === true)) flags.isDefault = true
        if (!existing.some((item) => item.focused === true)) flags.focused = true
        return putBase({ ...flags, ...input })
      }),
      update: (id, patch) => queue.run(async () => {
        const current = basesTable.get(id)
        if (!current) throw new Error(`knowledge base ${id} not found`)
        return putBase({ ...current, ...patch, datasourceIds: patch.datasourceIds ?? current.datasourceIds }, current)
      }),
      remove: (id) => queue.run(async () => {
        const current = basesTable.get(id)
        if (!current) throw new Error(`knowledge base ${id} not found`)
        const copyIds = new Set((current.datasourceIds ?? []).map(Number))
        await basesTable.delete(id)
        const warnings = await purgeKnowledgeBaseData(id, copyIds)
        if (listBases().length === 0) {
          await logTable.deleteMany(logTable.entries().map(([key]) => key))
        }
        return { removed: true, warnings }
      }),
      /**
       * 把知识库上的数据源 id 换成它自己的副本，并带走范围、采集状态和原料。
       * @param {string} id
       * @param {number} fromId
       * @param {number} toId
       */
      rebindDatasource: (id, fromId, toId) => queue.run(async () => {
        const current = basesTable.get(id)
        if (!current) throw new Error(`knowledge base ${id} not found`)
        const previous = Number(fromId)
        const nextId = Number(toId)
        const scopes = { ...(current.scopes ?? {}) }
        const collects = { ...(current.collects ?? {}) }
        if (scopes[String(previous)]) {
          scopes[String(nextId)] = scopes[String(previous)]
          delete scopes[String(previous)]
        }
        if (collects[String(previous)]) {
          collects[String(nextId)] = collects[String(previous)]
          delete collects[String(previous)]
        }
        await materials.retargetDatasource(id, previous, nextId)
        return putBase({
          datasourceIds: current.datasourceIds.map((item) => item === previous ? nextId : item),
          scopes,
          collects,
        }, current)
      }),
      bind: (id, datasourceId) => queue.run(async () => {
        const current = basesTable.get(id)
        if (!current) throw new Error(`knowledge base ${id} not found`)
        const nextId = Number(datasourceId)
        if (!Number.isInteger(nextId) || nextId <= 0) throw new Error('datasourceId is required')
        if (current.datasourceIds.includes(nextId)) return current
        return putBase({ datasourceIds: [...current.datasourceIds, nextId] }, current)
      }),
      unbind: (id, datasourceId) => queue.run(async () => dropBoundDatasource(id, datasourceId)),
      setScope: (id, datasourceId, tables) => queue.run(async () => {
        const current = basesTable.get(id)
        if (!current) throw new Error(`knowledge base ${id} not found`)
        const nextId = Number(datasourceId)
        if (!current.datasourceIds.includes(nextId)) throw new Error('datasource is not bound to this knowledge base')
        const scopes = { ...(current.scopes ?? {}) }
        const next = normalizeScopes({ [String(nextId)]: { tables } })
        if (next[String(nextId)]) scopes[String(nextId)] = next[String(nextId)]
        else delete scopes[String(nextId)]
        return putBase({ scopes }, current)
      }),
      setDefault: (id) => queue.run(() => replaceFlag(id, 'isDefault')),
      setFocus: (id) => queue.run(() => replaceFlag(id, 'focused')),
      noteCollect: (id, datasourceId, status) => queue.run(async () => {
        const current = basesTable.get(id)
        if (!current) throw new Error(`knowledge base ${id} not found`)
        const nextId = Number(datasourceId)
        if (!current.datasourceIds.includes(nextId)) throw new Error('datasource is not bound to this knowledge base')
        const collects = { ...(current.collects ?? {}) }
        collects[String(nextId)] = {
          state: status.state,
          error: status.error ?? null,
          finishedAt: now(),
        }
        return putBase({ collects }, current)
      }),
    },
    requireBound(knowledgeBaseId, datasourceId) {
      const base = basesTable.get(knowledgeBaseId)
      if (!base) throw new Error(`knowledge base ${knowledgeBaseId} not found`)
      const id = Number(datasourceId)
      if (!base.datasourceIds.includes(id)) throw new Error('datasource is not bound to this knowledge base')
      return base
    },
    resolveBase(knowledgeBaseId) {
      const all = listBases()
      if (knowledgeBaseId) {
        const found = all.find((item) => item.id === knowledgeBaseId)
        if (!found) throw new Error(`knowledge base ${knowledgeBaseId} not found`)
        return found
      }
      if (all.length === 0) throw new Error('create a knowledge base first')
      return all.find((item) => item.focused) ?? all.find((item) => item.isDefault) ?? all[0]
    },
    /**
     * 不再把无主页面或原料收成知识库。启动清理由 reconcileOrphans 删除这些行。
     */
    adoptLegacy() {
      return queue.run(async () => null)
    },
    /** 启动时清理指向已删除知识库的附属行。 */
    reconcileOrphans: () => queue.run(() => reconcileOrphans()),
  }
}
