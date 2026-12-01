# Fork changes vs official `deepseek-ai/deepseek-harness`

Sync branch: `sync/upstream-reapply-20261201`
Base: `upstream/master` (`841f76d3c5`, includes `dsh-v0.2.3-alpha.3`)
Pre-sync backup: branch `backup/pre-upstream-sync-20261201-155628`, tag `backup-pre-upstream-sync-20261201-155628` (`043e38c12c`)
Prior backup (kept): `backup/pre-upstream-sync-20261105-095546`

Strategy: take official master as the tree, then re-apply only core analysis features.

## Re-applied (KEEP)

| Area | Paths | Reason |
|------|-------|--------|
| Local analysis plugins | moved to [guoke92/dsh-local-plugins](https://github.com/guoke92/dsh-local-plugins); harness keeps `local-plugins/README.md` pointer | Core product lives outside this fork |
| Knowledge Agent Notes | `.agents/notes/implemented/architecture/2026-11-10-*`, `2026-12-01-*` | Shipped derivation fingerprints / extract-corroborate rationale |
| Panel command flags | `packages/interaction/commands/**`, `docs/subsystems/commands*` | `listed` / `recordResult` / `recordLifecycle` so panel RPCs do not pollute chat/session |
| Hide panel commands in chat | `packages/client/ui-chat/.../chat-visibility.ts` (+ test) | Hide `wiki` / `datasource` / `memory`; merged with upstream Team + system-prompt rules |
| Honor `listed: false` | `packages/client/ui-commands/.../service.ts` (+ test) | Command palette must not list panel RPCs |
| Desktop web stream fetch | `apps/web/src/main.ts` (+ test) | Plugin reload path uses page `fetch` instead of broken EventSource |
| DeepSeek transport cause | `packages/llm/llm-deepseek/src/adapter.ts` (+ test) | Surface `errorChain` in TRANSPORT failures for diagnose |
| Wiki nav mark on trailing | in `dsh-local-plugins` wiki client (`sidebar.panellist.trailing`) | Upstream already ships trailing; fork no longer patches ui-sidebar |

## Dropped / obsolete (not re-applied)

| Area | Former paths | Reason |
|------|--------------|--------|
| Cordis type catalog mirror | `packages/extensions/tool-cordis/src/api-catalog.ts` | Upstream removed the catalog; inspect is provider-driven now |
| Sidebar `PanelAccessory` | `packages/client/ui-sidebar/...` accessory slot | Replaced by upstream `sidebar.panellist.trailing` |
| Desktop `authenticatedHostFetch` | `apps/desktop/...` | Upstream cookie cleanup already covers this |
| Markdown Mermaid/Vega charts | `packages/client/ui-primitives/...` | Optional; not required for KB analysis |
| `dsh web restart` / `restart-desktop.sh` | CLI + local script | Dev convenience only |
| Wholesale architecture notes checkout | `.agents/notes/implemented/architecture/**` | Only knowledge notes are fork-owned; rest stay upstream |

## Completeness notes

- `local-plugins/` is restored from the pre-sync backup tip.
- Wiki compile status marks register on `sidebar.panellist.trailing` (upstream slot), not the old fork-only accessory slot.
- `api-catalog` CommandDefinition strings are no longer maintained.

## Plugin extraction (2026-12-01)

`local-plugins/` sources were extracted to https://github.com/guoke92/dsh-local-plugins.
Install into a profile with `dsh plugin --profile <name> add link:…` or `github:guoke92/dsh-local-plugins#path:…` (see `local-plugins/README.md`).
Harness KEEP patches (commands / chat-visibility / web fetch / llm transport cause) remain in this repository.
