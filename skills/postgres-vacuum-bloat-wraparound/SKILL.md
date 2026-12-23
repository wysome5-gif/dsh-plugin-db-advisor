---
name: postgres-vacuum-bloat-wraparound
description: "PostgreSQL table and index bloat, dead tuples, autovacuum tuning, transaction ID (XID) and MultiXact wraparound prevention, and INVALID index cleanup via REINDEX CONCURRENTLY."
---

# PostgreSQL 膨胀、Autovacuum、XID 回卷与 `INVALID` 索引治理（`postgres-vacuum-bloat-wraparound`）

## 适用场景与路由边界

- **主触发场景**：
  - 表/索引严重膨胀、`n_dead_tup` 堆积、Autovacuum 跟不上或频繁触发 `to prevent wraparound`。
  - XID（Transaction ID）或 MultiXact ID 年龄逼近回卷阈值（告警或只读保护风险）。
  - `CREATE INDEX CONCURRENTLY` / `REINDEX CONCURRENTLY` 中断后遗留 `INVALID` 索引清理。
- **边界与转交规则（防冲突）**：
  - `pg_wal` 目录暴涨或复制槽积压：**转交** `postgres-wal-disk-cleanup`。
  - 锁队列雪崩或 `idle in transaction` 阻塞：**联动/转交** `postgres-lock-and-stuck-triage`（注意：长事务与失效复制槽也会阻断 Vacuum 推进 `xmin`）。
  - **强制安全红线**：生产大表**严禁**盲目执行 `VACUUM FULL`（会持有 `AccessExclusiveLock` 全程锁表并双倍占用磁盘空间）。

## 强制官方查证

给出治理 SQL 前，必须先调用 `db_official_doc_lookup` 核对官方文档原文：

1. Vacuum / Autovacuum / XID 回卷：`engine="postgres"`, `directUrl="https://www.postgresql.org/docs/16/routine-vacuuming.html"`, `query="transaction ID wraparound autovacuum"`（按用户指定主版本替换 `/16/`）
2. `REINDEX CONCURRENTLY` / `INVALID` 索引：`engine="postgres"`, `directUrl="https://www.postgresql.org/docs/16/sql-reindex.html"`, `query="REINDEX CONCURRENTLY invalid"`

## 分级排障与修复 SOP

### 1. `[只读]` Dead Tuples、XID 年龄与阻断 `xmin` 源头取证

```sql
-- [只读] 检查各数据库 XID 与 MultiXact 年龄（接近 20 亿即有回卷停写风险）
SELECT datname,
       age(datfrozenxid) AS xid_age,
       mxid_age(datminmxid) AS mxid_age,
       pg_size_pretty(pg_database_size(datname)) AS db_size
FROM pg_database
ORDER BY age(datfrozenxid) DESC;

-- [只读] 查看 top 膨胀/高 dead tuples 及 XID 最老的表
SELECT schemaname, relname,
       n_live_tup, n_dead_tup,
       ROUND(100.0 * n_dead_tup / GREATEST(n_live_tup + n_dead_tup, 1), 2) AS dead_pct,
       age(c.relfrozenxid) AS rel_xid_age,
       mxid_age(c.relminmxid) AS rel_mxid_age,
       last_vacuum, last_autovacuum,
       pg_size_pretty(pg_total_relation_size(c.oid)) AS total_size
FROM pg_stat_user_tables s
JOIN pg_class c ON c.oid = s.relid
ORDER BY age(c.relfrozenxid) DESC, n_dead_tup DESC
LIMIT 25;

-- [只读] 查找阻止 VACUUM 回收 dead tuples 的四大元凶（长事务/prepared/复制槽）
SELECT 'backend' AS source, pid::text AS id, backend_xmin AS xmin, state, LEFT(query, 100) AS detail
FROM pg_stat_activity WHERE backend_xmin IS NOT NULL OR backend_xid IS NOT NULL
UNION ALL
SELECT 'prepared_xact', gid, transaction::text::xid, 'prepared', owner
FROM pg_prepared_xacts
UNION ALL
SELECT 'repl_slot', slot_name, COALESCE(xmin, catalog_xmin), active::text, slot_type
FROM pg_replication_slots WHERE xmin IS NOT NULL OR catalog_xmin IS NOT NULL;
```

```sql
-- [只读] 检查当前正在运行的 VACUUM 进度与 INVALID 索引
SELECT p.pid, a.datname, p.relid::regclass AS table_name, p.phase,
       p.heap_blks_total, p.heap_blks_scanned, p.heap_blks_vacuumed, p.index_vacuum_count
FROM pg_stat_progress_vacuum p
JOIN pg_stat_activity a ON a.pid = p.pid;

SELECT idx.indrelid::regclass AS table_name,
       idx.indexrelid::regclass AS invalid_index,
       pg_size_pretty(pg_relation_size(idx.indexrelid)) AS index_size
FROM pg_index idx
WHERE NOT idx.indisvalid;
```

### 2. `[变更]` 安全治理步骤（先清阻断，再在线回收）

1. 先解除阻断 `xmin` 的长事务、残留 `PREPARE TRANSACTION` 或失效复制槽（复制槽操作须先联动 `postgres-wal-disk-cleanup` 确认下游）。
2. 对 XID 老化表执行常规 **`VACUUM`（非 FULL，不锁业务读写）**：
   ```sql
   -- [变更] 普通 VACUUM（如索引极大且紧急防回卷，可评估 INDEX_CLEANUP OFF，但事后仍需正常清理）
   VACUUM (VERBOSE, ANALYZE) <schema.table>;
   ```
3. 针对 `INVALID` 索引：确认无依赖后清理或在线重建：
   ```sql
   -- [变更] 若是重复的失效索引（原索引已存在），使用 CONCURRENTLY 删除
   DROP INDEX CONCURRENTLY <schema.invalid_index_name>;
   -- [变更] 若是既有索引重建中断变为 INVALID，在线重新 REINDEX（注意会生成新对象）
   REINDEX INDEX CONCURRENTLY <schema.invalid_index_name>;
   ```
4. 针对热点大表，按表级调优 Autovacuum 触发比例（避免全局盲改）：
   ```sql
   -- [变更] 降低超大表 autovacuum 触发阈值，使清理更勤更平稳
   ALTER TABLE <schema.table> SET (
     autovacuum_vacuum_scale_factor = 0.02,
     autovacuum_vacuum_threshold = 50000
   );
   ```

### 3. `[高危]` 回收物理空间与防回卷红线

- `[高危]` **严禁**对生产大表直接执行 `VACUUM FULL` 或 `CLUSTER`（全程 `AccessExclusiveLock` 阻塞所有读写且临时占用额外 1x~2x 磁盘）。物理缩容应优先使用 **`pg_repack`** 在线工具或低峰期维护窗口。
- `[高危]` 若 XID 年龄已触发数据库拒绝写入（进入单用户防回卷保护），须停服并在单用户模式下执行 `VACUUM FREEZE`，**严禁**跳过风险评估直接修改 `autovacuum_freeze_max_age` 拖延治理。

## 输出格式规范

1. **官方查证依据与链接**（`routine-vacuuming.html` / `sql-reindex.html`）。
2. **`[只读]` 取证 SQL**：XID/MultiXact 年龄、dead tuples、四大 `xmin` 阻断源、`INVALID` 索引。
3. **`[变更]` 在线治理步骤**：常规 `VACUUM`、`REINDEX/DROP INDEX CONCURRENTLY`、表级 Autovacuum 调优。
4. **`[高危]` 禁止事项与替代方案**（禁盲目 `VACUUM FULL`、推荐 `pg_repack`）。

## 抓取失败降级声明

若 `db_official_doc_lookup` 返回超时、404 或未命中目标段落，须在回复开头如实注明「未能实时拉取官方文档原文，以下基于对应版本通行规范给出，执行前请本地复核」，严禁伪造官方链接或原文措辞。
