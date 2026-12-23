---
name: postgres-lock-and-stuck-triage
description: "PostgreSQL lock blocking and stuck query triage for AccessExclusiveLock DDL lock queue pileup, idle in transaction, pg_blocking_pids, pg_stat_activity, pg_locks, and slow scans."
---

# PostgreSQL 锁等待、`idle in transaction` 与 DDL 队列雪崩排查（`postgres-lock-and-stuck-triage`）

## 适用场景与路由边界

- **主触发场景**：
  - PostgreSQL SQL 卡死、锁阻塞链、`pg_blocking_pids` 排查。
  - `idle in transaction` / `idle in transaction (aborted)` 长期占位不释放锁或阻止快照推进。
  - DDL（如 `ALTER TABLE`、`CREATE INDEX`）等待 `AccessExclusiveLock` / `ShareLock` 引发的后续读写队列雪崩。
  - 慢扫描或长查询耗时排查。
- **边界与转交规则（防冲突）**：
  - 表/索引膨胀、dead tuples 堆积、Autovacuum 卡死或 XID 回卷：**转交** `postgres-vacuum-bloat-wraparound`。
  - `pg_wal` 爆满：**转交** `postgres-wal-disk-cleanup`。
  - 密码忘记或 `pg_hba.conf` 认证失败：**转交** `postgres-admin-auth-recovery`。

## 强制官方查证

给出处置 SQL 与参数建议前，必须先调用 `db_official_doc_lookup` 核对官方文档原文：

1. 显式锁模式与冲突矩阵：`engine="postgres"`, `directUrl="https://www.postgresql.org/docs/16/explicit-locking.html"`, `query="AccessExclusiveLock lock modes"`（按用户指定主版本替换 `/16/`）
2. 统计与活动视图：`engine="postgres"`, `directUrl="https://www.postgresql.org/docs/16/monitoring-stats.html"`, `query="pg_stat_activity wait_event"`
3. 锁超时/空闲事务超时参数：`engine="postgres"`, `query="lock_timeout idle_in_transaction_session_timeout"`

## 分级排障与修复 SOP

### 1. `[只读]` 定位活动会话、阻塞链与锁队列

```sql
-- [只读] 找出所有阻塞他人且正在等待/执行或 idle in transaction 的关键会话
SELECT a.pid,
       a.usename,
       a.datname,
       a.application_name,
       a.client_addr,
       a.state,
       a.wait_event_type,
       a.wait_event,
       NOW() - a.xact_start AS xact_age,
       NOW() - a.query_start AS query_age,
       pg_blocking_pids(a.pid) AS blocked_by,
       LEFT(a.query, 200) AS query_preview
FROM pg_stat_activity a
WHERE a.state <> 'idle'
  AND a.pid <> pg_backend_pid()
ORDER BY xact_age DESC NULLS LAST, query_age DESC NULLS LAST
LIMIT 40;
```

```sql
-- [只读] 展开具体锁类型（识别 AccessExclusiveLock 排队雪崩）与受影响对象
SELECT l.pid,
       a.state,
       l.locktype,
       l.relation::regclass AS target_relation,
       l.mode,
       l.granted,
       NOW() - a.query_start AS wait_age,
       pg_blocking_pids(l.pid) AS blocked_by,
       LEFT(a.query, 150) AS query_preview
FROM pg_locks l
JOIN pg_stat_activity a ON a.pid = l.pid
WHERE l.locktype IN ('relation', 'transactionid', 'virtualxid', 'tuple')
  AND (NOT l.granted OR l.pid IN (SELECT unnest(pg_blocking_pids(pid)) FROM pg_stat_activity))
ORDER BY l.granted ASC, wait_age DESC NULLS LAST
LIMIT 50;
```

```sql
-- [只读] 单独排查 idle in transaction（常为未提交应用事务或连接池异常）
SELECT pid, usename, application_name, client_addr, state,
       NOW() - state_change AS idle_in_xact_age,
       LEFT(query, 200) AS last_query
FROM pg_stat_activity
WHERE state LIKE 'idle in transaction%'
ORDER BY state_change ASC;
```

### 2. `[变更]` 按「先解队头，再止血根源」顺序恢复

- **情形 A：DDL 等待 `AccessExclusiveLock` 堵住所有后续 `SELECT`**：
  优先取消排队中的 DDL 请求（`pg_cancel_backend`），瞬间放行后续业务查询：
  ```sql
  -- [变更] 温柔取消指定等待/慢查询（不影响连接池 TCP 会话）
  SELECT pg_cancel_backend(<ddl_or_slow_pid>);
  ```
- **情形 B：`idle in transaction` 长期占位阻塞他人**：
  确认业务无长批处理风险后，仅终止该单一连接：
  ```sql
  -- [变更] 终止单条已核实的 idle in transaction 会话（会自动回滚未提交事务）
  SELECT pg_terminate_backend(<blocker_pid>);
  ```
- **情形 C：预防再次雪崩（会话级 DDL 超时保护）**：
  ```sql
  -- [变更] 后续执行线上 DDL 前务必设置短 lock_timeout 与 statement_timeout
  SET lock_timeout = '3s';
  SET statement_timeout = '30s';
  ```

### 3. `[高危]` 风险与禁止事项

- `[高危]` 严禁对整个库批量执行 `pg_terminate_backend(pid)`（会击穿应用连接池并引发大规模重连/回滚风暴）。
- `[高危]` 终止正在执行大量 DML 的写入进程前需评估回滚与 VACUUM 清理开销（PG 回滚本身快于 MySQL Undo，但会产生 dead tuples）。
- `[高危]` 若涉及 `lock_timeout` / `idle_in_transaction_session_timeout` 的全局 `ALTER SYSTEM`，需评估对长报批/ETL 会话的影响并优先按角色/数据库粒度配置。

## 输出格式规范

1. **官方查证依据与链接**（`explicit-locking.html` / `monitoring-stats.html`）。
2. **`[只读]` 取证 SQL**：阻塞树（`pg_blocking_pids`）、`AccessExclusiveLock` 队列、`idle in transaction`。
3. **`[变更]` 止血步骤**：区分 `pg_cancel_backend` 与 `pg_terminate_backend` 的适用场景。
4. **`[高危]` 防护与长效治理**（`lock_timeout`、`idle_in_transaction_session_timeout`、无锁 DDL 替代思路）。

## 抓取失败降级声明

若 `db_official_doc_lookup` 返回超时、404 或未命中目标段落，须在回复开头如实注明「未能实时拉取官方文档原文，以下基于对应版本通行规范给出，执行前请本地复核」，严禁伪造官方链接或原文措辞。
