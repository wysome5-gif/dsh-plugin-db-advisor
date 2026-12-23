---
name: postgres-wal-disk-cleanup
description: "PostgreSQL pg_wal disk full troubleshooting for replication slot lag, archive_command failures, archive_status backlog, max_slot_wal_keep_size, and safe checkpoint/WAL recovery without rm or pg_resetwal."
---

# PostgreSQL `pg_wal` 暴涨与磁盘满排查（`postgres-wal-disk-cleanup`）

## 适用场景与路由边界

- **主触发场景**：
  - `pg_wal` 目录异常暴涨、磁盘接近或达到 100% 导致数据库只读/宕机风险。
  - 失效或不活跃复制槽（Replication Slot）阻止 WAL 回收。
  - `archive_command` 连续失败导致 `archive_status/*.ready` 堆积、Checkpoint 阻塞或 `wal_keep_size` 过大。
- **边界与转交规则（防冲突）**：
  - 表/索引膨胀或 dead tuples 治理：**转交** `postgres-vacuum-bloat-wraparound`。
  - **绝对红线**：**严禁**手动 `rm` 删除 `pg_wal/` 下的任何 WAL 段文件；**严禁**拿 `pg_resetwal` 当作清空间手段（会导致静默数据损坏、主从断裂与无法恢复）。

## 强制官方查证

给出任何参数或清理方案前，必须先调用 `db_official_doc_lookup` 核对官方文档原文：

1. WAL 配置与保留机制：`engine="postgres"`, `directUrl="https://www.postgresql.org/docs/16/wal-configuration.html"`, `query="wal configuration max_wal_size checkpoint"`（按用户指定主版本替换 `/16/`）
2. 复制槽与 WAL 保留上限：`engine="postgres"`, `directUrl="https://www.postgresql.org/docs/16/runtime-config-replication.html"`, `query="max_slot_wal_keep_size wal_keep_size replication slot"`

## 分级排障与修复 SOP

### 1. `[只读]` 磁盘、复制槽、归档与 WAL 配置全盘点

```bash
# [只读] 确认 pg_wal 实际体积及 archive_status 中 .ready 积压数量
df -hP
du -sh "$PGDATA"/pg_wal "$PGDATA"/pg_wal/archive_status
find "$PGDATA"/pg_wal/archive_status -name '*.ready' | wc -l
```

```sql
-- [只读] 检查 WAL 相关核心参数
SELECT name, setting, unit, source
FROM pg_settings
WHERE name IN (
  'wal_level', 'archive_mode', 'archive_command',
  'max_wal_size', 'min_wal_size', 'wal_keep_size',
  'max_slot_wal_keep_size', 'checkpoint_timeout', 'checkpoint_completion_target'
)
ORDER BY name;

-- [只读] 排查所有复制槽保留的 WAL 量（重点关注 active = false 或 lag 巨大）
SELECT slot_name, slot_type, database, active, active_pid,
       wal_status, restart_lsn,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained_wal
FROM pg_replication_slots
ORDER BY pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn) DESC NULLS LAST;

-- [只读] 检查 WAL 归档成功/失败计数与最近报错时间
SELECT archived_count, last_archived_wal, last_archived_time,
       failed_count, last_failed_wal, last_failed_time
FROM pg_stat_archiver;

-- [只读] 检查当前流复制备库状态
SELECT pid, application_name, client_addr, state, sync_state,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn)) AS replay_lag
FROM pg_stat_replication;
```

### 2. `[变更]` 按根因安全释放 `pg_wal`（禁止手工 `rm`）

- **情形 A：废弃/失活复制槽导致 WAL 无法回收**（确认对应备库/CDC/Debezium 已永久下线后）：
  ```sql
  -- [变更] 删除确认废弃的复制槽，并触发 CHECKPOINT 加速 WAL 回收
  SELECT pg_drop_replication_slot('<obsolete_slot_name>');
  CHECKPOINT;
  ```
- **情形 B：`archive_command` 失败导致 `.ready` 堆积**：
  优先修复目标归档存储（权限/空间/网络/密钥），确保 `archive_command` 恢复返回 exit code `0`，PostgreSQL 会自动归档并回收旧 WAL；不要直接删 `.ready` 文件（会导致备份链路出现 WAL 空洞）。
- **情形 C：预防未来单个故障槽拖垮主库磁盘**：
  ```sql
  -- [变更] 设置单槽 WAL 保留硬上限（需评估备库重拉成本）
  ALTER SYSTEM SET max_slot_wal_keep_size = '50GB';
  SELECT pg_reload_conf();
  ```
- **应急空间缓冲（仅在磁盘即将 100% 宕机前）**：先临时扩容挂载卷，或安全清理**非 `pg_wal` 的无关日志/临时导出文件**腾出空间让 `CHECKPOINT` 和归档得以继续。

### 3. `[高危]` 绝对禁止操作声明

- `[高危]` **严禁 `rm -f $PGDATA/pg_wal/*`**：会直接破坏崩溃恢复一致性，可能导致数据库无法启动或静默丢数据。
- `[高危]` **严禁将 `pg_resetwal` 作为释放磁盘的工具**：它仅用于灾备最后手段强制拉起已损坏集群，运行后必须立刻逻辑导出重建库且无法保证数据完整。
- `[高危]` 删除活跃或尚有下游依赖的复制槽会导致逻辑复制/CDC 断点丢失或备库需要全量重做（`pg_basebackup`），必须经业务/下游确认。

## 输出格式规范

1. **直接风险回应**（如用户询问能否直接 `rm`，首段即明确**绝对禁止**）与官方依据链接。
2. **`[只读]` 取证命令**：`pg_replication_slots`、`pg_stat_archiver`、`pg_stat_replication`、`pg_settings`、`archive_status`。
3. **`[变更]` 根因修复与 `CHECKPOINT` 回收流程**。
4. **`[高危]` 禁止清单与长效预防**（`max_slot_wal_keep_size`、监控告警）。

## 抓取失败降级声明

若 `db_official_doc_lookup` 返回超时、404 或未命中目标段落，须在回复开头如实注明「未能实时拉取官方文档原文，以下基于对应版本通行规范给出，执行前请本地复核」，严禁伪造官方链接或原文措辞。
