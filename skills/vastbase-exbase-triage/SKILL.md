---
name: vastbase-exbase-triage
description: "Vastbase G100 (V2.2.15) and exBase (V4.12) troubleshooting for vb_ctl, vsql, HAS high availability, openGauss kernel, Oracle/MySQL/PG compatibility, GUC, WDR, pg_xlog, and exBase migration services (exbase_confdb, dts-nodemgr, dts-metanode, kafka, zookeeper, SSL/OOM/ulimit)."
---

# Vastbase G100 与 exBase 排障及迁移运维（`vastbase-exbase-triage`）

## 适用场景与路由边界

- **主触发场景**：
  - **Vastbase G100（默认 `V2.2.15`）**：基于 openGauss 内核的关系型数据库排障与运维，包括 `vb_ctl` 启停与状态异常、`vsql` 连接、HAS 高可用集群与主备 `switchover`/`failover`、Oracle/MySQL/PostgreSQL/SQLServer 兼容模式、GUC 参数、WDR 诊断报告、锁等待与慢 SQL、例行维护与日志/WAL（`pg_xlog`）磁盘治理。
  - **exBase（默认 `V4.12`）**：海量数据一键式异构数据库迁移系统排障，包括离线/在线/双向同步/反向迁移作业异常、数据源管理（如 JDK8 TLS1.0/1.1 SSL 认证失败）、`exbase_confdb` / `dts-nodemgr` / `dts-metanode` / `kafka` / `zookeeper` / `exbase` 服务启停异常、连接数耗尽、`too many open files`、OOM 及磁盘满后恢复。
- **边界与转交规则（防冲突）**：
  - 纯社区版 **PostgreSQL** 问题转交对应的 `postgres-*` Skill（勿与 Vastbase G100 的 `vb_ctl` / `vsql` / `pg_xlog` 混用）。
  - 仅涉及 **源端 Oracle / MySQL / MariaDB** 自身内核故障（非 exBase 迁移工具侧）时，转交对应的 `oracle-*` / `mysql-*` Skill。

## 强制官方查证

给出任何修复命令或参数建议前，必须先调用 `db_official_doc_lookup` 核对海量数据官方文档原文（插件会自动调用 `docs.vastdata.com.cn` 官方检索与正文 API，支持中文或英文术语）：

- **Vastbase G100 检索**（`engine="vastbase"`, `book="vastbaseg100"`, 默认版本 `V2.2.15`）：
  - `query="vb_ctl"`（数据库启停与控制工具）
  - `query="HAS"`（高可用服务与主备切换）
  - `query="WDR"` / `query="慢SQL诊断"` / `query="例行维护"`
  - `query="GUC"` / `query="兼容性"` / 具体错误码
  - 官方文档入口（可直接传 `directUrl`）：`https://docs.vastdata.com.cn/zh_CN/VastbaseG100/V2.2.15/1/5e69c6c52baf495fa711a525d1336bd6`
  - 常用直连页：
    - 启停数据库：`directUrl="https://docs.vastdata.com.cn/zh_CN/VastbaseG100/V2.2.15/1/e1b847876be44a0e91b845127399c43d"`
    - 高可用集群：`directUrl="https://docs.vastdata.com.cn/zh_CN/VastbaseG100/V2.2.15/1/869ecd9545dc4d62b6246104a062dab4"`
    - 例行维护：`directUrl="https://docs.vastdata.com.cn/zh_CN/VastbaseG100/V2.2.15/1/a85bbb77bfe346c68c9350527a1cb112"`
- **exBase 检索**（`engine="vastbase"`, `book="exbase"`, 默认版本 `V4.12`）：
  - `query="启停与状态查看"` / `query="SSL认证"` / `query="too many open files"` / `query="Out Of Memory"` / `query="磁盘满"` / `query="Oracle相关"`
  - 官方文档根入口（传 `directUrl` 并附 `query` 自动在 V4.12 内检索）：`https://docs.vastdata.com.cn/zh_CN/exBase/V4.12/1`
  - 常用直连页：
    - 启停与状态查看：`directUrl="https://docs.vastdata.com.cn/zh_CN/exBase/V4.12/1/7a55baf38d944891b32d18e71d9e0ccf"`
    - 数据源 SSL 认证：`directUrl="https://docs.vastdata.com.cn/zh_CN/exBase/V4.12/1/d65a1a6e9b9b44b7b5426685546cb6e4"`

## 分级排障与修复 SOP

### A. Vastbase G100（V2.2.15）

#### 1. `[只读]` 服务状态、兼容模式与运行诊断

```bash
# [只读] 切换至数据库安装操作系统用户（如 vastbase）检查服务状态与磁盘
vb_ctl status -D "$PGDATA"
df -hP
du -sh "$PGDATA"/pg_xlog "$PGDATA"/pg_log 2>/dev/null
```

```sql
-- [只读] 使用 vsql 核对版本、数据库兼容模式（A=Oracle / B=MySQL / PG）与会话锁等待
SELECT version();
SELECT datname, datcompatibility FROM pg_database;

SELECT pid, usename, datname, state, enqueue, waiting,
       now() - query_start AS query_age,
       LEFT(query, 200) AS query_preview
FROM pg_stat_activity
WHERE state <> 'idle' AND pid <> pg_backend_pid()
ORDER BY query_age DESC NULLS LAST
LIMIT 30;

-- [只读] 检查主备复制与复制槽积压
SELECT * FROM pg_stat_replication;
SELECT slot_name, slot_type, active, restart_lsn FROM pg_replication_slots;
```

#### 2. `[变更]` 受控启停、参数调整与例行维护

```bash
# [变更] 按官方 vb_ctl 规范启停或重启（默认 mode=fast，等待事务超时 60s）
vb_ctl start -D "$PGDATA"
vb_ctl restart -m fast -t 60 -D "$PGDATA"
# [变更] 仅重载配置（如 pg_hba.conf / 可动态生效 GUC 参数，免重启）
vb_ctl reload -D "$PGDATA"
```

- 性能问题优先通过官方 **WDR 诊断报告** 与 **慢 SQL 诊断** 定位执行计划、索引缺失或锁等待，再做表级/索引级维护；日志爆盘仅清理已归档历史 `pg_log`，不要直接删除正在写入的文件。

#### 3. `[高危]` Vastbase G100 风险红线

- `[高危]` **严禁**手动 `rm` 删除 `$PGDATA/pg_xlog/` 下的事务日志段（会导致实例无法启动或数据损坏）。
- `[高危]` **严禁**在未确认主备日志延迟、业务连接已切走及 HAS/DCS 仲裁状态的情况下直接执行 `vb_ctl failover` 或 `vb_ctl stop -m immediate`（易引发脑裂、事务丢失或长时间故障恢复）。
- `[高危]` 涉及跨主/小版本升级或修改影响数据存储/兼容性的核心 GUC 参数，须先完成全量备份并走维护窗口。

---

### B. exBase 异构迁移系统（V4.12）

#### 1. `[只读]` 组件健康态、资源瓶颈与日志取证

```bash
# [只读] 检查 exBase 全部核心服务状态
systemctl status exbase_confdb zookeeper kafka dts-metanode dts-nodemgr exbase --no-pager

# [只读] 排查磁盘、内存/OOM 与文件描述符上限
df -hP
free -h
dmesg -T | grep -iE "oom|killed process" | tail -n 30
ulimit -n
```

- 常见迁移故障对照（须先经 `db_official_doc_lookup` 复核）：
  - **添加数据源提示 SSL 认证失败**：常见于 JDK8 默认禁用 `TLSv1` / `TLSv1.1` 与老版本源库握手失败，按官方文档确认源库协议与安全配置后再调整。
  - **达到最大连接数 / `too many open files` / OOM**：先核对迁移并发度、源/目标库 `max_connections`、进程 `LimitNOFILE` 与 JVM 堆内存，切勿盲目拉满并发。
  - **全量/增量作业异常或报告表数不一致**：区分「库表结构+数据」与「仅迁移数据」范围口径，检查作业日志与预检查项清单。

#### 2. `[变更]` 按严格依赖顺序启停 exBase 服务

遵循官方 `启停与状态查看` 顺序（**先基础组件后业务进程；停止时反向**）：

```bash
# [变更] 启动顺序
systemctl start exbase_confdb
systemctl start zookeeper
systemctl start kafka
systemctl start dts-metanode
systemctl start dts-nodemgr
systemctl start exbase

# [变更] 停止顺序（确认已暂停或无关键在线任务后执行）
systemctl stop exbase
systemctl stop dts-nodemgr
systemctl stop dts-metanode
systemctl stop exbase_confdb
systemctl stop kafka
systemctl stop zookeeper
```

#### 3. `[高危]` exBase 迁移安全红线

- `[高危]` **严禁**在全量/增量迁移作业运行中强杀 `exbase_confdb` 或手动删除配置库/Kafka/ZooKeeper 元数据目录（会导致作业断点丢失且磁盘满清理后系统无法恢复）。
- `[高危]` 生产业务切流或启用反向迁移逃生通道前，**必须**完成结构校验与数据一致性校验，禁止跳过校验直接切换应用流量。

## 输出格式规范

1. **产品与版本判定**：明确区分 **Vastbase G100（`V2.2.15`）** 还是 **exBase（`V4.12`）**，列出 `db_official_doc_lookup` 实际返回的官方来源 URL 与要点。
2. **`[只读]` 取证命令**：`vb_ctl`/`vsql` 或 `systemctl`/资源日志排查命令。
3. **`[变更]` 修复与操作步骤**：严格遵循官方命令参数与 exBase 组件启停依赖顺序。
4. **`[高危]` 红线与回滚/校验提示**。

## 抓取失败降级声明

若 `db_official_doc_lookup` 返回超时、404 或未命中目标段落，须在回复开头如实注明「未能实时拉取官方文档原文，以下基于对应版本通行规范给出，执行前请本地复核」，严禁伪造官方链接或原文措辞。
