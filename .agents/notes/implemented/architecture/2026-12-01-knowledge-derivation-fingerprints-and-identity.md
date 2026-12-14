# Agent Note: Knowledge derivation fingerprints and object identity

Status: implemented

English | [中文](2026-12-01-knowledge-derivation-fingerprints-and-identity.zh.md)

## Problem

The extract and compile stages decided what to redo from `material.status` and from a `refreshKind` marker. `status` recorded that a derivation had run once, not that it still matched its input: a material sat `decided` while its relation verdicts, its column roles, or its whole page body had moved on. The only repair paths were "collect again" and "open a proposal", so a stale extract was invisible and a stale page stayed served.

Three concrete failures followed. `stage` did not exist, so the selector could not express "extract is current but the page is not". `decided` was terminal in the transition table, so the moment a material could be selected again, `projectTechnical` would throw from its success path (`transition(id, 'decided')`) and from its `catch` (`transition(id, 'failed')`) and abort the whole batch. And derived rows pointed at identity that did not exist: 443 `enum_member` and 500 `biz_label` retrieval hits referenced objects that were never written, while pages carried no link to the object they described.

The two fingerprints that existed could not carry this. `structureHash` covers table, column types, primary key, indexes, and declared foreign keys. The scaffold also reads `column.role`, `column.dictionary`, and `evidence.relations`, none of which any hash covered: a relation verdict moving `review` to `accepted` adds a node and an edge while all three existing hashes stay put.

## Decision

Derivation is driven by inputs, not by recorded status.

1. **Two fingerprints, each the hash of its function's real input.** `extractFp` hashes `extractScaffoldInputs(material)`, a normalized projection of exactly what `buildExtractScaffoldDelta` reads, including the assertion key used as the anchor and the accepted-or-review relation verdicts, in a stable order. `pageFp` hashes `renderDbTable(evidence)` — the body that will be written. Profile-only changes move `pageFp` and leave `extractFp`; relation-verdict and assertion-key changes move `extractFp`.
2. **`stage()` is the selector.** `failed` / `needs-extract` / `needs-project` / `needs-pages` / `settled`. `status` stays for the panel only. `refreshKind` is deleted; it meant "extract unchanged, page changed", which `stage()` now derives.
3. **Legacy packages get stamped once.** A material with no `artifacts.extract.fp` may be judged current by the old `extractHash`, and is then stamped with the current `extractFp`; from then on only `fp` is compared. This keeps the existing knowledge base from being re-mined, without letting a relation change go unnoticed forever.
4. **`decided` reopens.** The transition table accepts `decided → captured | failed | decided`. `decided → decided` is the success-path rewrite; `decided → failed` is the failure path, and is written rather than swallowed. `failed → decided` stays illegal: a failed material returns to `captured` first.
5. **`canonical` is the only identity registry.** A retrieval hit's `objectId` must already exist, otherwise the hit is replaced by a `dangling_hit` coverage gap. A page resolves its `subjectId` before writing and is rejected when the policy requires a page and nothing resolves. A written page back-fills `canonical.refs.pageSlug`. Term hits get their own `kind: 'term'` object instead of borrowing the observed column's identity.
6. **One lemma per vocabulary.** `retrievalCaliber` in contracts folds the object `CALIBERS` onto the three-value retrieval caliber; `DATASOURCE_TYPES` has one definition; extract node and link fields come from one spec that generates both the tool JSON Schema and the validator.
7. **Completion is a terminal state, and its scope is the round.** `settleRound` requires every material in the round to be sealed with a current extract and a complete verdict; compile requires writes that actually landed, measured from a counter the tables advance themselves rather than from a number a caller reports. The round's materials and its write baseline are recorded on the task when the round starts, so an unrelated material elsewhere in the base cannot fail this round and a later round is not credited with an earlier one's writes. `wiki_pipeline_finish` refuses `done` when the settlement fails.
8. **Writes land before they are reported.** `applyDecision`, `promoteDraft`, `revertTo`, `writePageTrace`, and the log take their turn on the single-writer queue and are awaited; a page write that throws returns `rejected`, and log keys come from a monotonic sequence rather than the queue-visible `size`.

A material whose extract is stale is not projected. Projection cannot change the extract fingerprint, so projecting a `needs-extract` material would publish a page built from a superseded extract and then re-select the material every round without ever converging. `needs-extract` waits for re-extraction; each extraction write (scaffold, commit, seal, unseal) stamps its own `fp` and artifact hash, so the projection compares against the bundle that actually exists.

A fingerprint is written only by the extraction write that produced it. Projection never fills one in for a package it did not check, because a fabricated fingerprint turns the staleness test off: a material left `projected` without an `extract` group reports `needs-extract` rather than re-projecting every round. Stamping a legacy package takes the same check as retention — the bundle must still match the current evidence — so a package built for an earlier verdict is left stale instead of being declared current. `stampLegacyExtract` refuses without a checker rather than stamping unverified.

Recollection decides bundle retention from the extract input, not from the content hash. A relation verdict reaches storage in `evidence` and `assertions` while `contentHash`, `structureHash`, and `profileHash` all stay put, so an "identical content" recapture still has to write the new evidence and drop the superseded bundle; otherwise the next compile stamps the current `fp` onto the old nodes and the missing endpoint never comes back. A content or structure change drops the bundle unconditionally, a `no_model` scaffold seal is always discarded, and a model seal survives only while its anchors still resolve against the live assertions. Scaffold nodes are recomputed regardless of whether model nodes sit beside them: a verdict change moves `support` without touching a node id or an anchor key, so comparing only that half of the bundle while trusting anchors would let a package built for `review` pass as current for `accepted`. A package with no `origin` — written before the field existed — is attributed by its `scaffold:` id prefix instead of being skipped wholesale, because the compatibility stamping exists precisely for those packages. The comparison covers the node and link sets plus each link's `support`, not `confidence`: raising a confidence is a legitimate extraction result and must not invalidate a package. A bundle carrying no scaffold nodes at all is checked by anchors alone. The scaffold rebuild is keyed off the same judgement, so a stale seal cannot block it.

Relations and lead output are validated as a whole: one non-conforming node or link rejects the batch and returns per-item reasons instead of being filtered out. `origin` is stamped by the writer — `scaffold` from the scaffold builder, `model` by `commitExtractDelta`, overriding whatever the caller sent — because a model may submit nodes under `scaffold:` ids and a prefix cannot be trusted.

## Alternatives considered

- **Keep `status` plus `refreshKind` and add a third marker.** Rejected: each marker is a fact about a past run, and every new derivation kind would need another one. Hashing the input answers "is this still current" for any kind.
- **Hash the chosen structural fields by hand.** Rejected: the first attempt omitted `column.role`, `column.dictionary`, and relation verdicts, which is exactly the drift it was meant to catch. Projecting the function's real input is the only version that stays correct when the consumer changes.
- **Bump `WIKI_DOMAIN_VERSION` for `artifacts`.** Rejected: `materialRecord` and `pageRecord` are `.passthrough()` and `validateRawMaterial` does not inspect the new fields, so existing rows read unchanged; a version bump would invent a migration boundary with nothing behind it.
- **Let `extractFp` fall back to the legacy hash whenever it matches.** Rejected: the legacy hash excludes relation verdicts, so it matches after a verdict change and repairs nothing — the changed package would be treated as current forever.
- **Point `biz_label` hits at the column and mark them accepted.** Rejected: it makes the hit caliber disagree with an `observed` object and drops the "term awaiting corroboration" distinction.
- **Silently drop invalid extract nodes.** Rejected: it is how 176 submitted nodes and 75 links became zero additions with no error the lead could act on.

## Consequences

- A material can be re-projected without re-collecting; a profile-only refresh republishes the page with the new row count and leaves the extract fingerprint alone.
- `wiki_extract_unseal` exists as a 24th tool. It is needed only to append to a package the model itself sealed; the collection path clears the bundle on new input, so a stale extract re-scaffolds without it.
- A scaffold seal is a placeholder: `commitExtractDelta` lets the lead keep submitting after it, and blocks only a seal with no `no_model` abstention and no `model` node.
- The first compile after upgrade stamps 28 legacy packages and publishes the 9 tables that were `decided` with no page; the second compile is a no-op.
- Existing rows keep their gaps: dangling hits and groundings become coverage items, and `backfillIdentity` reports what it would write before writing it.
- `renderDbTable` still selects relations from the material evidence, so rejecting a relation removes it from search but not from a page already published.

## Required verification

- `node --test` under `local-plugins/contracts`, `local-plugins/datasource`, and `local-plugins/wiki`.
- Fingerprint acceptance: a profile-only refresh changes the body and leaves `extractFp`; a relation verdict moving `review` to `accepted` changes `extractFp` and makes the sealed package stale; an assertion-key drift changes `extractFp`; every extraction write leaves `artifacts.extract.hash` equal to the bundle's artifact hash.
- Completion acceptance: a round that projected materials settles `ok` on real writes, the same baseline judged again reports no writes, a material outside the round does not fail it while an unsealed material inside it does, and a round with no `materialIds` reports no assessable materials.
- Recollection acceptance: a relation-verdict change written through capture reaches `evidence`, drops the superseded bundle, and makes the rebuilt scaffold follow the new verdict; a content change drops the bundle unconditionally; a model seal whose anchors still resolve survives; a `no_model` seal never does.
- Transition acceptance: an already-`decided` material re-projects without throwing, and a failed re-projection records `failed` and its reason.
- Convergence: scaffold, lead commit, seal, then two compiles — the first decides, the second reports zero decisions and leaves the page version unchanged.
- Identity acceptance: a page that cannot resolve a subject under a `required` policy is rejected rather than published, and a resolved page carries `subjectId` and back-fills `refs.pageSlug`. Resolution goes through the compiler's own slug table, so a slug carrying a `_2` deduplication suffix or truncated to the length limit still resolves.
- Rejection acceptance: a non-conforming node, link, self-merge, cross-base merge, or grounding against a missing id fails with the reason and leaves `canonical` unchanged.
- Append idempotence: feeding a body that already carries `## 抽取` back into `appendExtractSection` leaves exactly one such section.
- Log keys: 70 appended lines produce 70 distinct contiguous keys after the existing maximum.
- `pnpm run typecheck`.

This extends the runtime decided in [knowledge extract rounds and corroborate compile](../../implemented/architecture/2026-11-10-knowledge-extract-corroborate-rounds.md); the two-stage panel pipeline and its presets are unchanged.
