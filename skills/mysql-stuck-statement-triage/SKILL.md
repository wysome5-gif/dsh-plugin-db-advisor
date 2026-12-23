---
name: mysql-stuck-statement-triage
description: "MySQL and MariaDB stuck SQL troubleshooting for Waiting for table metadata lock (MDL), InnoDB row lock waits, long-running transactions, deadlocks, and slow full-table scans."
---

# MySQL / MariaDB 语句卡死、MDL 锁与慢扫描排查（`mysql-stuck-statement-triage`）

## 适用场景与路由边界

- **主触发场景**：
  - SQL 执行长时间卡死、`Waiting for table metadata lock`（MDL 阻塞队列）。
  - InnoDB 行锁等待（`Lock wait timeout exceeded`）、长事务未提交（`trx_state='RUNNING'`）阻塞 DDL 或 Purge。
  - 慢扫描、全表扫描、`Sending data` / `Creating sort index` 长时间挂起。
- **边界与转交规则（防冲突）**：
  - **忘记 root 密码、`Access denied` 或无法认证登录**：转交 `mysql-admin-password-recovery`。
  - **严格区分引擎**：排查 MySQL（如 8.0/8.4）时必须传 `engine="mysql"`；排查 MariaDB（如 10.11/11.4）时必须传 `engine="mariadb"`，严禁混用两者的系统表字段与官方文档结论。

## 强制官方查证

给出处置方案前，必须先调用 `db_official_doc_lookup` 核对对应引擎官方文档原文：

- **MySQL 场景**：
  - `engine="mysql"`, `directUrl="https://dev.mysql.com/doc/refman/8.0/en/metadata-locking.html"`, `query="metadata locking"`（如用户指定 `8.4`，替换 URL 版本号）
  - 行锁/事务视图：`engine="mysql"`, `query="data_locks data_lock_waits innodb_trx"`
- **MariaDB 场景**：
  - `engine="mariadb"`, `query="metadata locks information_schema metadata_lock_info"`（从 `mariadb.com/docs/server/llms.txt` 匹配官方 `.md` 原文）
  - 长事务/锁：`engine="mariadb"`, `query="innodb_trx innodb_lock_waits SHOW PROCESSLIST"`

## 分级排障与修复 SOP

### 1. `[只读]` 会话、长事务与锁阻塞链路取证

```sql
-- [只读] 查看活跃且非 Sleep 会话（关注 State 与 Time）
SELECT id, user, host, db, command, time, state, LEFT(info, 200) AS sql_preview
FROM information_schema.processlist
WHERE command <> 'Sleep'
ORDER BY time DESC
LIMIT 30;

-- [只读] 查看当前运行中的长事务（MySQL / MariaDB 通用）
SELECT trx_id, trx_state, trx_started,
       TIMESTAMPDIFF(SECOND, trx_started, NOW()) AS trx_seconds,
       trx_mysql_thread_id, trx_rows_locked, trx_rows_modified,
       LEFT(trx_query, 200) AS trx_query
FROM information_schema.innodb_trx
ORDER BY trx_started ASC;
```

**MySQL 8.0+ 专用 `[只读]` 锁与 MDL 诊断**：

```sql
-- [只读] MySQL 8.0+ 行锁等待关系（已替代 5.7 的 innodb_lock_waits）
SELECT r.trx_id AS waiting_trx_id, r.trx_mysql_thread_id AS waiting_thread,
       LEFT(r.trx_query, 150) AS waiting_query,
       b.trx_id AS blocking_trx_id, b.trx_mysql_thread_id AS blocking_thread,
       LEFT(b.trx_query, 150) AS blocking_query,
       w.waiting_lock_id, w.blocking_lock_id
FROM performance_schema.data_lock_waits w
JOIN information_schema.innodb_trx b ON b.trx_id = w.blocking_engine_transaction_id
JOIN information_schema.innodb_trx r ON r.trx_id = w.requesting_engine_transaction_id;

-- [只读] MySQL 8.0+ MDL 持有者与等待者（需启用 wait/lock/metadata/sql/mdl instrument）
SELECT ml.object_type, ml.object_schema, ml.object_name,
       ml.lock_type, ml.lock_status, t.processlist_id, t.processlist_user,
       t.processlist_time, LEFT(t.processlist_info, 150) AS info
FROM performance_schema.metadata_locks ml
JOIN performance_schema.threads t ON t.thread_id = ml.owner_thread_id
WHERE ml.object_schema NOT IN ('performance_schema', 'mysql')
ORDER BY ml.object_schema, ml.object_name, ml.lock_status;
```

**MariaDB 专用 `[只读]` MDL 与行锁诊断**：

```sql
-- [只读] MariaDB 若已加载 metadata_lock_info 插件，可直接查 MDL 持有者
SELECT thread_id, lock_mode, lock_duration, lock_type, table_schema, table_name
FROM information_schema.metadata_lock_info;

-- [只读] MariaDB 行锁等待关系
SELECT * FROM information_schema.innodb_lock_waits LIMIT 20;
```

```sql
-- [只读] 慢扫描/未走索引排查（对疑似慢 SELECT 使用 EXPLAIN）
EXPLAIN <疑似慢查询 SELECT>;
```

### 2. `[变更]` 精准终止阻塞源（先查清业务再 Kill）

- 优先**协调业务方提交/回滚**空闲长事务；或终止阻塞队列头部的 DDL 等待者（若 MDL 雪崩由一个未获锁的 `ALTER TABLE` 引发，Kill 该 DDL 即可瞬间恢复后续所有读写）。
- 如确认可安全回滚，再执行：
  ```sql
  -- [变更] 仅终止已核实的单一阻塞连接（优先 KILL QUERY 保留连接，必要时 KILL CONNECTION）
  KILL QUERY <thread_id>;
  -- 若为 Sleep/未提交长事务占位导致 MDL 阻塞，需 KILL CONNECTION：
  KILL CONNECTION <thread_id>;
  ```

### 3. `[高危]` 风险与禁止事项

- `[高危]` 严禁批量 Kill 所有连接或直接 Kill 正在做大批量 `UPDATE`/`DELETE` 的写入事务（会导致漫长 Undo 回滚，反而拖垮 I/O 与主从延迟）。
- `[高危]` 线上大表变更（`ALTER TABLE`）建议在 `lock_wait_timeout` 受控条件下执行，或评估在线 DDL（`ALGORITHM=INPLACE/INSTANT`、`pt-online-schema-change` / `gh-ost`），严禁无超时保护直接下发阻塞性 DDL。

## 输出格式规范

1. **引擎判定与官方查证链接**（明确 `mysql` 或 `mariadb`）。
2. **`[只读]` 取证 SQL**：区分 MDL 阻塞链、InnoDB 行锁等待、长事务与执行计划。
3. **`[变更]` 止血顺序**：先解 MDL 队头 / 协调业务回滚 / 单点 `KILL QUERY` 或 `KILL CONNECTION`。
4. **`[高危]` 回滚耗时与防范建议**（`innodb_lock_wait_timeout`、`lock_wait_timeout`）。

## 抓取失败降级声明

若 `db_official_doc_lookup` 返回超时、404 或未命中目标段落，须在回复开头如实注明「未能实时拉取官方文档原文，以下基于对应版本通行规范给出，执行前请本地复核」，严禁伪造官方链接或原文措辞。
