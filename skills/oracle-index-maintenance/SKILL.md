---
name: oracle-index-maintenance
description: "Oracle index maintenance for ORA-08104 cleanup, ALTER INDEX REBUILD ONLINE, PARALLEL/NOPARALLEL degree read-write fixes, unusable indexes, and DBMS_REPAIR.ONLINE_INDEX_CLEAN."
---

# Oracle 索引维护与 `ORA-08104` 清理（`oracle-index-maintenance`）

## 适用场景与路由边界

- **主触发场景**：
  - `ORA-08104: this index object is being online built or rebuilt` 异常中断残留清理。
  - 索引 `PARALLEL` 并行度读写异常、`DEGREE` 误配、`ALTER INDEX ... REBUILD ONLINE`、`UNUSABLE` 索引恢复与统计信息更新。
- **边界与转交规则（防冲突）**：
  - 仅处理索引维护相关问题；其他无关 `ORA-` 错误码转交 `oracle-official-lookup`。
  - 若因表空间或 ASM 磁盘组满导致索引重建中断，联动 `oracle-rac-gc-asm-triage`（ASM）或核对表空间剩余容量。
  - **强制安全红线**：使用 `PARALLEL` 完成索引重建后，**必须**提醒执行 `NOPARALLEL` 复位，防止后续 OLTP 查询误走并行执行计划引发 CPU/PX 进程风暴。

## 强制官方查证

在给出任何修复 SQL 前，必须先调用 `db_official_doc_lookup` 核对官方文档原文：

1. `ORA-08104` 场景：`engine="oracle"`, `book="errmg"`, `query="ORA-08104"`
2. `DBMS_REPAIR.ONLINE_INDEX_CLEAN`：`engine="oracle"`, `book="arpls"`, `query="DBMS_REPAIR ONLINE_INDEX_CLEAN"`
3. `ALTER INDEX REBUILD ONLINE` / `PARALLEL`：`engine="oracle"`, `book="sqlrf"`, `query="ALTER INDEX REBUILD ONLINE PARALLEL"`

## 分级排障与修复 SOP

### 1. `[只读]` 索引状态与并行度取证

```sql
-- [只读] 查询目标索引的状态、并行度、分区属性与对象 ID
SELECT owner, index_name, table_name, status, degree, instances, partitioned, uniqueness
FROM dba_indexes
WHERE owner = UPPER('&owner')
  AND index_name = UPPER('&index_name');

SELECT object_id, object_name, object_type, status, last_ddl_time
FROM dba_objects
WHERE owner = UPPER('&owner')
  AND object_name = UPPER('&index_name');
```

```sql
-- [只读] 排查 ORA-08104 对应的残留在线重建条目与活动会话
SELECT obj#, flags, smon_scn_time
FROM sys.ind_online$
WHERE obj# = &index_object_id;

SELECT s.sid, s.serial#, s.inst_id, s.username, s.event, s.status, s.sql_id
FROM gv$lock l
JOIN gv$session s ON s.sid = l.sid AND s.inst_id = l.inst_id
WHERE l.id1 = &index_object_id;
```

```sql
-- [只读] 排查高并行度（DEGREE != '1' / '0'）的风险索引
SELECT owner, index_name, table_name, degree, instances, status
FROM dba_indexes
WHERE owner NOT IN ('SYS','SYSTEM')
  AND (TRIM(degree) NOT IN ('0', '1') OR UPPER(TRIM(degree)) = 'DEFAULT')
ORDER BY owner, index_name;
```

### 2. `[变更]` 清理 `ORA-08104` 残留状态

确认无活动会话正在重建该索引后，优先使用官方 `DBMS_REPAIR.ONLINE_INDEX_CLEAN` 清理，严禁直接 DELETE `sys.ind_online$`：

```sql
-- [变更] 官方在线索引清理函数（返回 TRUE 表示清理成功）
DECLARE
  v_cleaned BOOLEAN;
BEGIN
  v_cleaned := DBMS_REPAIR.ONLINE_INDEX_CLEAN(
    object_id     => &index_object_id,
    wait_for_lock => DBMS_REPAIR.LOCK_WAIT
  );
  DBMS_OUTPUT.PUT_LINE('cleaned = ' || CASE WHEN v_cleaned THEN 'TRUE' ELSE 'FALSE' END);
END;
/
```

> 若返回 `FALSE` 或报锁超时，先核查持有 `TX`/`TM`/`OD` 锁的残留会话或等待 SMON 自动清理，**禁止**手改数据字典基表。

### 3. `[变更]` 在线重建与强制 `NOPARALLEL` 复位

```sql
-- [变更] 评估目标表空间容量充足后，再按业务低峰期控制并行度在线重建
ALTER INDEX &owner..&index_name REBUILD ONLINE PARALLEL 4 NOLOGGING;

-- [变更] 【强制复位】重建完成后立即恢复串行度与 LOGGING 属性（防止后续 OLTP 误走并行）
ALTER INDEX &owner..&index_name NOPARALLEL LOGGING;

-- [变更] 刷新校验（确认 STATUS = VALID 且 DEGREE = 1）
SELECT owner, index_name, status, degree, logging
FROM dba_indexes
WHERE owner = UPPER('&owner')
  AND index_name = UPPER('&index_name');
```

> 注意：若环境开启 `FORCE LOGGING` 或存在 Data Guard 备库，请**去掉** `NOLOGGING`，以免导致备库块损坏或需要额外恢复。

### 4. `[高危]` 大表/分区/全局索引注意事项

- `[高危]` 对大表执行非 `ONLINE` 的 `REBUILD` 或对 `UNUSABLE` 全局索引直接重建会阻塞 DML 写入，必须经变更审批并安排维护窗口；分区索引建议按分区逐个 `REBUILD PARTITION ... ONLINE`。
- `[高危]` 严禁使用未核实 `PARALLEL` 度数（如无上限 `PARALLEL`）占满全部 PX Server。

## 输出格式规范

1. **官方文档要点与链接**（引用 `db_official_doc_lookup` 实际返回的 URL）。
2. **`[只读]` 取证 SQL**：对象 ID、状态、并行度、锁持有者。
3. **`[变更]` / `[高危]` 修复 SQL**：包含 `DBMS_REPAIR.ONLINE_INDEX_CLEAN`、重建、`NOPARALLEL` 复位及 DG/NOLOGGING 风险提示。
4. **复核步骤**：验证 `STATUS='VALID'`、`DEGREE='1'` 且无残留 `ind_online$`。

## 抓取失败降级声明

若 `db_official_doc_lookup` 返回超时、404 或未命中目标段落，须在回复开头如实注明「未能实时拉取官方文档原文，以下基于对应版本通行规范给出，执行前请本地复核」，严禁伪造官方链接或原文措辞。
