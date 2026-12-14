# local-plugins moved

分析相关插件已迁出到独立仓库：

**https://github.com/guoke92/dsh-local-plugins**

本地检出（与本 harness 并列）：

```bash
git clone https://github.com/guoke92/dsh-local-plugins.git ../dsh-local-plugins
cd ../dsh-local-plugins && pnpm install
```

安装到 Desktop profile：

```bash
PLUGINS="$(cd ../dsh-local-plugins && pwd)"
dsh plugin --profile desktop add \
  "link:$PLUGINS/wiki" \
  "link:$PLUGINS/datasource" \
  "link:$PLUGINS/analyst" \
  "link:$PLUGINS/memory" \
  "link:$PLUGINS/beelog"
```

或直接从 GitHub 子目录安装（无需本地 clone）：

```bash
dsh plugin --profile desktop add \
  "github:guoke92/dsh-local-plugins#path:wiki" \
  "github:guoke92/dsh-local-plugins#path:datasource" \
  "github:guoke92/dsh-local-plugins#path:analyst" \
  "github:guoke92/dsh-local-plugins#path:memory" \
  "github:guoke92/dsh-local-plugins#path:beelog"
```

安装后重启 Desktop / 对应 profile。

若 Desktop 开发态把 home 从 `.desktop-build/development/home` 迁到 `.desktop-dev/home`，`link:` 相对 symlink 可能断裂（`@local/*` 打不开）。在 profile 目录重跑 `pnpm install`。本地 `./restart-desktop.sh` 也会在启动前检查并修复这些链接。
