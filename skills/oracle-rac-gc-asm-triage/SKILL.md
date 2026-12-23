---
name: oracle-rac-gc-asm-triage
description: "Oracle RAC performance and ASM triage for gc wait events, private interconnect packet loss/MTU mismatch, GV$ global locks/enqueues, ASM diskgroup mount failures, ORA-15xxx errors, and ASM rebalance."
---

# Oracle RAC `gc` 等待、私网性能与 ASM 故障排查（`oracle-rac-gc-asm-triage`）

## 适用场景与路由边界

- **主触发场景**：
  - 跨节点 `gc` 等待事件飙升（如 `gc cr block busy`、`gc buffer busy acquire/release`、`gc current block lost`、`gc cr multi block request`）。
  - RAC 私网丢包、MTU 不一致、网卡错包/重传或延迟过高。
  - `GV$` 全局锁/阻塞链分析（`enq: TX` / `enq: TM` / `enq: SQ` / `library cache lock` 跨节点争用）。
  - ASM 实例与磁盘组故障：无法 Mount、`ORA-15xxx`、成员盘 `OFFLINE`/`MISSING`、Rebalance 慢或空间告警。
- **边界与转交规则（防冲突）**：
  - 若 **CRS/OHASD 无法启动或节点正在被驱逐/重启**，**先转交** `oracle-rac-cluster-triage` 稳定集群，再回来排查 `gc` / ASM。
  - 仅诊断目录（`adump`/ADR）满盘不归本 Skill，转交 `oracle-diag-file-cleanup`。

## 强制官方查证

输出诊断结论或变更语句前，必须调用 `db_official_doc_lookup` 核对官方文档原文：

1. `gc` 等待与 RAC 调优：`engine="oracle"`, `book="racad"`, `query="<具体 gc 事件或 Global Cache>"`
2. ASM 磁盘组/Rebalance：`engine="oracle"`, `book="ostmg"`, `query="ASM disk group mount rebalance power"`
3. `ORA-15xxx` 错误码：`engine="oracle"`, `book="errmg"`, `query="ORA-15xxx"`

## 分级排障与修复 SOP

### 1. `[只读]` `gc` 等待与跨节点全局阻塞取证

```sql
-- [只读] 查看各实例当前 top gc 等待事件与平均等待时间
SELECT inst_id, event, total_waits, time_waited_micro,
       ROUND(time_waited_micro / GREATEST(total_waits, 1) / 1000, 2) AS avg_wait_ms
FROM gv$system_event
WHERE event LIKE 'gc %'
ORDER BY time_waited_micro DESC
FETCH FIRST 20 ROWS ONLY;

-- [只读] 查看跨节点活动阻塞会话（重点关注 FINAL_BLOCKING_INSTANCE / SESSION）
SELECT inst_id, sid, serial#, username, status, event, seconds_in_wait,
       sql_id, final_blocking_instance, final_blocking_session
FROM gv$session
WHERE blocking_session IS NOT NULL
   OR event LIKE 'gc %'
ORDER BY seconds_in_wait DESC
FETCH FIRST 30 ROWS ONLY;

-- [只读] 检查 Global Cache 丢包与传输延迟统计
SELECT inst_id, name, value
FROM gv$sysstat
WHERE name IN (
  'gc cr blocks received', 'gc cr block receive time',
  'gc current blocks received', 'gc current block receive time',
  'gc blocks lost', 'gc blocks corrupt'
)
ORDER BY inst_id, name;
```

### 2. `[只读]` 私网丢包、MTU 与连通性检查（OS 层）

```bash
# [只读] 检查私网接口 MTU、丢包/错包与链路速率（替换 eth_priv 为实际私网网卡）
ip -s link show <eth_priv>
# [只读] 测试节点间巨帧（如 MTU=9000，则 ICMP payload = 8972，加 -M do 禁止分片）
ping -c 10 -M do -s 8972 <peer_priv_ip>
# [只读] 查看 UDP 错误与丢包计数
netstat -su | grep -iE "error|drop|buffer|reassembl"
```

### 3. `[只读]` ASM 磁盘组、磁盘状态与 Rebalance 进度

```sql
-- [只读] 在 ASM 实例查看磁盘组挂载状态、冗余类型与剩余空间
SELECT group_number, name, state, type, total_mb, free_mb, usable_file_mb, required_mirror_free_mb
FROM v$asm_diskgroup
ORDER BY group_number;

-- [只读] 检查异常状态成员盘（HEADER_STATUS / MOUNT_STATUS / STATE）
SELECT group_number, disk_number, name, path, header_status, mode_status, state, total_mb, free_mb
FROM v$asm_disk
WHERE mode_status <> 'ONLINE' OR state <> 'NORMAL' OR header_status <> 'MEMBER'
ORDER BY group_number, disk_number;

-- [只读] 查看正在进行的 Rebalance 任务与预估剩余分钟数
SELECT group_number, operation, state, power, actual, sofar, est_work, est_rate, est_minutes
FROM v$asm_operation;
```

### 4. `[变更]` 受控调优与恢复动作

- **`gc` 热点争用优化**：
  - `[变更]` 对热点索引/序列评估是否将 `SEQUENCE` 调整为 `CACHE 1000+ NOORDER`（减少 `enq: SQ` / `gc current block`），或在应用层按节点做服务亲和性（Service Affinity）将读写热点收敛到单一实例。
- **ASM Rebalance 调速**：
  - `[变更]` 确认存储 I/O 余量后，可在低峰期调整 `POWER`（`0` 为暂停，过高会抢占业务 I/O）：
    ```sql
    -- [变更] 适度调整 Rebalance 并发度（示例 power 4）
    ALTER DISKGROUP &dg_name REBALANCE POWER 4;
    ```

### 5. `[高危]` 禁止盲目操作清单

- `[高危]` 禁止在业务高峰直接把私网接口 down/up 或在线修改 MTU（会瞬间触发节点心跳中断和 RAC 驱逐）。
- `[高危]` 针对 `ORA-15xxx` 或 `MISSING`/`OFFLINE` 成员盘，**严禁**盲目执行 `DROP DISK FORCE`、`dd` 清盘头或 `ALTER DISKGROUP ... MOUNT FORCE`；必须先核对多路径/存储阵列状态并确认冗余策略（EXTERNAL / NORMAL / HIGH）与数据丢失风险。

## 输出格式规范

1. **官方文档依据与链接**（`racad` / `ostmg` / `errmg`）。
2. **`[只读]` 取证 SQL 与 OS 命令**（`gc` 等待 / 全局锁 / 私网 MTU+丢包 / ASM 状态）。
3. **根因分层结论**（区分应用热点争用、私网物理/MTU 瓶颈、还是存储/ASM 故障）。
4. **`[变更]` / `[高危]` 修复方案与回滚/风险说明**。

## 抓取失败降级声明

若 `db_official_doc_lookup` 返回超时、404 或未命中目标段落，须在回复开头如实注明「未能实时拉取官方文档原文，以下基于对应版本通行规范给出，执行前请本地复核」，严禁伪造官方链接或原文措辞。
