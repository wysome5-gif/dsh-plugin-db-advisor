# `dsh-plugin-db-advisor`

面向 **Oracle（单机 + RAC）、MySQL / MariaDB、PostgreSQL、Vastbase G100 / exBase** 的 DeepSeek Harness（`dsh`）数据库排障增强插件。

采用 **「Cordis 工具 + 隔离挂载内置 Skills」** 架构，并基于五大数据库官方文档站点的免费静态目录、站内搜索、官方 JSON 文档 API 与 `llms.txt` 实现**零付费 Web Search API** 的官方文档精准查证。

> 本仓库已提交预编译的 `lib/`（`.js` 与 `.d.ts`），支持直接通过 `github:` 协议零构建安装。

---

## 快速安装（直接从 GitHub 安装）

> **环境要求**：Node.js >= 22.0.0，DeepSeek Harness >= 0.1.1（已在 **`0.4.0-rc.1`** 与 `0.3.0-rc.4` 验证，兼容 `0.3.x` / `0.4.x`）。

### 方式一：直接通过 GitHub 安装（推荐）

```bash
# 安装到 web Profile
dsh plugin --profile web add github:wysome5-gif/dsh-plugin-db-advisor

# 安装到 desktop Profile（执行前请先完全退出 DeepSeek Harness 桌面端进程）
dsh plugin --profile desktop add github:wysome5-gif/dsh-plugin-db-advisor

# 安装到 tui Profile
dsh plugin --profile tui add github:wysome5-gif/dsh-plugin-db-advisor
```

验证插件与隔离 Skill Provider 是否已写入配置树：

```bash
dsh --profile web --dump-config | grep -E "db-advisor|db-advisor-skills"
```

更新或卸载：

```bash
# 更新到最新提交（重新安装同一源）
dsh plugin --profile web add github:wysome5-gif/dsh-plugin-db-advisor

# 卸载
dsh plugin --profile web remove dsh-plugin-db-advisor
```

### 方式二：克隆到本地开发并软链挂载

```bash
git clone https://github.com/wysome5-gif/dsh-plugin-db-advisor.git
cd dsh-plugin-db-advisor
pnpm install
pnpm run build
dsh plugin --profile web add "link:$(pwd)"
```

安装完成后重启对应 `dsh` 端，并**新开一个会话**即可生效。

---

## 自动触发原理与手动手势

1. **自动匹配加载（`skill-catalog`）**：
   - 插件通过隔离的 `@deepseek-ai/dsh-skill-filesystem` 实例（`providerName: db-advisor`，`includeDefaultRoots: false`）扫描本包 `skills/` 目录。
   - 新会话启动时，`dsh` 的 `tool-skill` 会自动将全部 12 个 Skill 的 `name` 与 `description` 注入上下文目录。用户直接用自然语言提出数据库问题时，模型会自动匹配并加载对应 `SKILL.md`。
2. **强制官方查证（`db_official_doc_lookup`）**：
   - 工具注册在根 `ctx.tools`（`standard` / `chat` / `minimal` 预设都会继承）。
   - 所有 Skill 强制要求模型在给出修复建议前，先调用 `db_official_doc_lookup` 核对官方文档原文，再按 **`[只读]` 取证 → `[变更]` / `[高危]` 修复** 格式作答。
3. **手动强制触发（`/<skill-name>`）**：
   - 当问题描述较为模糊时，可在提问中直接输入 `/<skill-name>` 显式指定，例如：
     - `/oracle-index-maintenance 索引重建中断了怎么清理`
     - `/postgres-wal-disk-cleanup 磁盘快满了怎么处理`

---

## 12 个内置数据库排障 Skills

| Skill 名称 | 主要触发场景 | 边界与安全红线 | 官方查证来源 |
| :--- | :--- | :--- | :--- |
| `oracle-official-lookup` | `ORA-` / `TNS-` / `RMAN-` / `CRS-` / `PRCR-` / `PROC-` / `CLSR-` 错误码查证 | `ORA-08104` 转交索引维护；驱逐/启动联动 RAC 集群；`ORA-15xxx` 联动 ASM；审计满盘联动诊断清理 | `docs.oracle.com` (`errmg`) |
| `oracle-index-maintenance` | `ORA-08104` 残留清理、`REBUILD ONLINE`、`PARALLEL` 并行度读写异常、`UNUSABLE` 索引 | 仅处理索引维护；`PARALLEL` 重建后强制提醒 `NOPARALLEL` 复位 | `docs.oracle.com` (`errmg` / `arpls` / `sqlrf`) |
| `oracle-diag-file-cleanup` | `adump`、ADR（单机 + RAC `rdbms`/`crs`/`asm`/`tnslsnr`）、`adrci purge`、CHM 日志 | 业务表空间、FRA、ASM 业务磁盘组满盘不归本 Skill；严禁直接 `rm` 活跃 `alert.log` | `docs.oracle.com` (`sutil` / `refrn` / `cwadd`) |
| `oracle-rac-cluster-triage` | RAC 节点驱逐、GI/CRS/OHASD/CSSD 无法启动、OCR/Voting Disk、私网心跳、SCAN/VIP | 集群健康但仅出现 `gc` 慢或 ASM 问题转交 `oracle-rac-gc-asm-triage` | `docs.oracle.com` (`cwadd` / `errmg`) |
| `oracle-rac-gc-asm-triage` | RAC 跨节点 `gc` 等待、私网丢包/MTU、`GV$` 全局锁、ASM 无法 Mount/`ORA-15xxx`/Rebalance | 集群无法启动或节点驱逐先转交 `oracle-rac-cluster-triage` | `docs.oracle.com` (`racad` / `ostmg` / `errmg`) |
| `mysql-stuck-statement-triage` | MySQL/MariaDB SQL 卡死、`Waiting for table metadata lock`、InnoDB 行锁、长事务、慢扫描 | 忘记密码转交密码恢复；MySQL 与 MariaDB 严格分流 `engine` | `dev.mysql.com` / `mariadb.com` |
| `mysql-admin-password-recovery` | 忘记 `root` 密码、`Access denied`、`login-path`、`--init-file`、`--skip-grant-tables`、Docker/K8s | 容器/K8s 严禁双实例并发挂载同一数据卷；`--skip-grant-tables` 必加 `--skip-networking` | `dev.mysql.com` / `mariadb.com` |
| `postgres-lock-and-stuck-triage` | PG 锁等待、`idle in transaction`、DDL `AccessExclusiveLock` 队列雪崩、`pg_blocking_pids` | 膨胀/Autovacuum 转交膨胀 Skill；认证失败转交认证 Skill | `www.postgresql.org` (`explicit-locking.html` / `monitoring-stats.html`) |
| `postgres-vacuum-bloat-wraparound` | PG 表/索引膨胀、dead tuples、Autovacuum、XID/MultiXact 回卷、`INVALID` 索引 | `pg_wal` 满盘转交 WAL Skill；生产大表严禁盲目 `VACUUM FULL` | `www.postgresql.org` (`routine-vacuuming.html` / `sql-reindex.html`) |
| `postgres-wal-disk-cleanup` | PG `pg_wal` 暴涨、失效复制槽、`archive_command` 失败、磁盘满 | 严禁手动 `rm` 删除 `pg_wal` 文件或拿 `pg_resetwal` 清空间 | `www.postgresql.org` (`wal-configuration.html` / `runtime-config-replication.html`) |
| `postgres-admin-auth-recovery` | 忘记 `postgres` 密码、`pg_hba.conf` 锁死、Docker/K8s/Patroni/CNPG 恢复 | 优先本地 `peer` 与热加载（免重启）；严禁 `0.0.0.0/0 trust` | `www.postgresql.org` (`auth-pg-hba-conf.html` / `sql-alterrole.html`) |
| `vastbase-exbase-triage` | Vastbase G100 (`V2.2.15`) `vb_ctl`/`vsql`/HAS/WDR/兼容性/`pg_xlog` 及 exBase (`V4.12`) 异构迁移服务启停、SSL/OOM/ulimit 排障 | 纯社区 PG 转交 `postgres-*`；严禁 `rm` `pg_xlog`、盲目 `failover` 或运行中强杀 `exbase_confdb` | `docs.vastdata.com.cn` (`VastbaseG100` / `exBase`) |

---

## 零付费 API 查证与安全护栏

| 引擎 | 白名单域名 | 免费定位机制 |
| :--- | :--- | :--- |
| **Oracle** | `docs.oracle.com` | 缓存指定手册静态目录 `toc.htm` / `index.html`；`errmg` 按号段切片 Cause/Action |
| **PostgreSQL** | `www.postgresql.org` | 高频页面 `directUrl` 直连；长尾词走官网免费搜索并提取 `#docContent` |
| **MySQL** | `dev.mysql.com` | 高频页面 `directUrl` 直连；长尾词走官网免费搜索并优先匹配对应版本 `refman` |
| **MariaDB** | `mariadb.com` | 缓存官方 `llms.txt` 索引，本地匹配后直拉对应 `.md` 原文 |
| **Vastbase G100 / exBase** | `docs.vastdata.com.cn` | 调用官方公开 `/api-docCenter/search/searchPage` 与 `/api-docCenter/homePage/getDocContent/...` JSON API，将 ProseMirror AST 转为 Markdown；支持将页面 `directUrl` 自动重写为内容 API |

**内置护栏**：
- **零第三方运行时依赖**：内置轻量级纯 TypeScript HTML→Markdown 解析器（`src/html.ts`）与原生 `node:https` 抓取层，不依赖 `cheerio` / `turndown` / `undici`，安装极快且免疫 DSH ESM/CJS 热重载冲突。
- **原生 `node:https` 默认仅使用 IPv4**：默认绕过宿主进程的全局 `fetch` / `undici` 及 happy-eyeballs（`autoSelectFamily: false`），`ipFamily` 默认 `"ipv4"`（仅绑定已校验的 IPv4 地址，可选 `"auto"` 或 `"ipv6"`），彻底避免无全局 IPv6 路由的 Linux 主机在 Akamai/CDN 文档站点上出现 `ETIMEDOUT` / `ENETUNREACH`；同时内置 `gzip` / `deflate` / `br` 解压与解压前后双层 2 MB 体积限制。
- **白名单与 SSRF 防护**：仅允许 `https:` 且域名严格命中 `allowedDomains`；拒绝内嵌账号密码、IP 字面量、`localhost`/`*.local`/`*.internal` 以及 DNS 解析出的私网/回环/链路本地/保留 IPv4 & IPv6 地址；请求时直接绑定已校验 IP（消除 DNS 重绑定 TOCTOU 风险），手动重定向逐跳复验（最多 5 跳）。
- **体积与超时限制**：单次响应体上限 2 MB，透传调用方 `AbortSignal` 并受 `timeoutMs` 控制；返回结果截断至 5,600 字符以内，始终附带原始官方 URL。
- **两级本地磁盘缓存**：目录索引缓存 7 天（`indexTtlHours: 168`），单页正文缓存 48 小时（`pageTtlHours: 48`），默认目录 `~/.cache/dsh-plugin-db-advisor`。
- **抓取失败降级**：网络超时、404 或未命中时返回结构化降级提示，所有 Skill 要求模型如实注明「未能实时拉取官方文档原文，以下基于对应版本通行规范给出，执行前请本地复核」，严禁伪造链接或原文措辞。

---

## 自定义配置与 Skill 覆盖

插件默认配置位于 [cordis.patch.yml](./cordis.patch.yml)，可在 Profile 的用户配置层覆盖：

```yaml
- id: db-advisor
  config:
    defaultOracleVersion: "19"
    defaultMysqlVersion: "8.0"
    defaultMariadbVersion: "11.4"
    defaultPostgresVersion: "16"
    defaultVastbaseVersion: "V2.2.15"
    defaultExbaseVersion: "V4.12"
    timeoutMs: 12000
    cacheDir: "~/.cache/dsh-plugin-db-advisor"
    indexTtlHours: 168
    pageTtlHours: 48
    # 网络协议族策略："ipv4"（默认，仅 IPv4）| "auto"（IPv4 优先并回退 IPv6）| "ipv6"
    ipFamily: "ipv4"
    allowedDomains:
      - docs.oracle.com
      - dev.mysql.com
      - mariadb.com
      - www.postgresql.org
      - docs.vastdata.com.cn
```

如需针对团队规范微调某个内置 Skill，可在项目或用户的 `.dsh/skills/<skill-name>/SKILL.md` 下放置同名 Skill 进行覆盖，无需改动本插件包。

### Linux 无全局 IPv6 路由环境排查

- 本插件（`v0.1.3+`）零第三方运行时依赖，默认使用原生 `node:https`、`autoSelectFamily: false` 且 `ipFamily: "ipv4"`（仅绑定已校验的 IPv4 地址），开箱避开无 IPv6 路由导致的 `docs.oracle.com` / `dev.mysql.com` / `mariadb.com` 超时问题；如运行在纯 IPv6 环境，可将 `ipFamily` 改为 `"auto"` 或 `"ipv6"`。
- 如果 `dsh` 自带的 `web_fetch` 也在该 Linux 主机上出现同样超时，可在启动 `dsh` 时附加以下环境变量：

```bash
NODE_OPTIONS="--dns-result-order=ipv4first --no-network-family-autoselection" dsh web
```

---

## 启动联调 Checklist

启动 `dsh web` 后，新开会话并在 Trace 中逐项确认：

1. `Context injection · skill-catalog` 中已出现全部 12 个数据库 Skill，且日志无 `skill file ignored:` 警告。
2. 边界路由测试：
   - 「Oracle 报 `ORA-08104` 怎么清理？」→ 触发 `oracle-index-maintenance`
   - 「Oracle RAC 节点凌晨突然被驱逐重启了怎么查？」→ 触发 `oracle-rac-cluster-triage`
   - 「PostgreSQL `pg_wal` 目录把磁盘写满了能直接 `rm` 吗？」→ 触发 `postgres-wal-disk-cleanup`
   - 「MariaDB 11.4 出现 `Waiting for table metadata lock` 怎么排查？」→ 触发 `mysql-stuck-statement-triage`（`engine="mariadb"`）
   - 「Vastbase G100 的 `vb_ctl` 怎么重启？exBase 添加数据源报 SSL 认证失败怎么办？」→ 触发 `vastbase-exbase-triage`（`engine="vastbase"`）
3. 确认模型输出方案前先调用了 `db_official_doc_lookup`，且 `~/.cache/dsh-plugin-db-advisor/` 生成 `index/` 与 `page/` 缓存文件。

---

## 目录结构

```text
dsh-plugin-db-advisor/
├── package.json
├── cordis.patch.yml
├── tsconfig.json
├── icon.svg                # 插件管理器图标（SVG，适配 0.4.0-rc.1 插件元数据规范）
├── LICENSE
├── locale/
│   ├── en.json             # 英文插件元数据（meta.title / description / detail）
│   └── zh.json             # 中文插件元数据（meta.title / description / detail）
├── src/
│   ├── dsh-ambient.d.ts    # DeepSeek Harness 运行时最小环境类型声明
│   ├── config.ts           # 配置默认值与参数校验
│   ├── html.ts             # 零依赖 HTML 解析、噪声剔除与 Markdown 转换
│   ├── fetcher.ts          # 零付费 API 抓取、SSRF 防护、切片与两级缓存
│   └── index.ts            # Cordis 插件入口：注册 db_official_doc_lookup 工具
├── lib/                    # 预编译产物（供 github: 直接安装使用）
├── skills/                 # 12 个单层平铺的数据库排障 Skills
└── test/
    └── plugin.test.mjs     # 单元测试与 Skill/配置结构校验
```

> **开发注意**：`skills/` 必须保持单层平铺 `<skill-name>/SKILL.md`，不可按数据库建二级子目录，否则会被 `dsh-skill-filesystem` 静默忽略。

## 本地开发与测试

```bash
pnpm install
pnpm run typecheck
pnpm run build
pnpm test
```

> 发布新提交前请务必执行 `pnpm run build`，并将更新后的 `lib/*.js` 与 `lib/*.d.ts` 一并提交，以保证直接通过 GitHub 安装的用户开箱即用。

## 兼容说明

- **DeepSeek Harness `0.4.0-rc.1` 契约对齐**：
  - `package.json` 遵循 `@deepseek-ai/dsh-package-manifest`（`dsh.manifestVersion: 1`、`dsh.bundle.listedByDefault: true`、`engines.dsh: ">=0.1.1 || >=0.3.0-0 || >=0.4.0-0"`），同时导出 `./locale/*.json`、`./icon` 与 `./package.json`，在插件管理器中原生展示中英文标题、简介、详情文档（`README.md`）与图标。
  - `db_official_doc_lookup` 实现了 `presentCall` 与 `presentResult` 卡片呈现器，在 Web/Desktop UI 中以 `fetch` 类别卡片清晰展示查证引擎、版本/手册、查询词及缓存/降级状态。
- **零外部运行时依赖**：为兼容外部软链与 `github:` 安装（DeepSeek Harness 的 `@deepseek-ai/cordis` / `@deepseek-ai/schemastery` / `@deepseek-ai/dsh-tools` 内置于 `app.asar`），本插件不直接从 `@deepseek-ai/*` 导入运行时依赖，而是使用纯 TypeScript 配置校验与原生 `ToolDefinition` 注册到 `ctx.tools.register(...)`。

## License

[MIT](./LICENSE)
