---
name: oracle-diag-file-cleanup
description: "Oracle diagnostic file cleanup for adump, ADR (single instance and RAC rdbms/crs/asm/tnslsnr), adrci purge, alert.log, trace, incident, and CHM/osysmond disk usage exhaustion."
---

# Oracle 诊断文件与 `adump` / ADR 清理（`oracle-diag-file-cleanup`）

## 适用场景与路由边界

- **主触发场景**：
  - `adump`（`.aud` 审计文件）、ADR 目录（单机与 RAC 各节点 `rdbms`、`crs`、`asm`、`tnslsnr`）磁盘爆满。
  - `adrci` 保留策略配置与 `purge` 清理（`alert`、`trace`、`incident`、`cdump`、`hm`、`utscdmp`）。
  - GI/CHM（Cluster Health Monitor / `crf` / `osysmond`）日志占用过高。
- **边界与转交规则（防冲突）**：
  - **业务表空间、UNDO/TEMP、FRA（Fast Recovery Area）、ASM 业务磁盘组满盘**不归本 Skill；ASM 空间/Rebalance 转交 `oracle-rac-gc-asm-triage`，FRA/RMAN 归档报错转交 `oracle-official-lookup`。
  - 若节点已因磁盘 100% 导致 CRS 驱逐或重启，同步联动 `oracle-rac-cluster-triage`。

## 强制官方查证

制定清理策略与命令前，先调用 `db_official_doc_lookup` 核对官方参数与命令语法：

1. `adrci` 与 `PURGE` / `SET CONTROL`：`engine="oracle"`, `book="sutil"`, `query="ADRCI PURGE SHORTP_POLICY LONGP_POLICY"`
2. `AUDIT_FILE_DEST` / `AUDIT_TRAIL`：`engine="oracle"`, `book="refrn"`, `query="AUDIT_FILE_DEST"`
3. RAC GI/CRS ADR 与 CHM 日志路径（涉及 RAC 时）：`engine="oracle"`, `book="cwadd"`, `query="ADR Clusterware diagnostic repository"`

## 分级排障与修复 SOP

### 1. `[只读]` 磁盘占比与 ADR Home 盘点（单机 + RAC）

```bash
# [只读] 检查挂载点与大目录分布（RAC 需在每个节点分别执行）
df -hP
du -sh "$ORACLE_BASE"/diag/*/*/* 2>/dev/null | sort -hr | head -n 30
du -sh "$ORACLE_BASE"/admin/*/adump 2>/dev/null | sort -hr | head -n 20
du -sh "$GRID_BASE"/diag/*/*/* 2>/dev/null | sort -hr | head -n 30
```

```sql
-- [只读] 查看审计目录、ADR 基路径与诊断跟踪文件大小上限
SHOW PARAMETER diagnostic_dest
SHOW PARAMETER audit_file_dest
SHOW PARAMETER audit_trail
SHOW PARAMETER max_dump_file_size
```

```bash
# [只读] 列出 ADR Homes 与当前保留策略（SHORTP_POLICY / LONGP_POLICY 单位：小时）
adrci exec="show homes"
adrci exec="set homepath diag/rdbms/<db_unique>/<inst>; show control"
# [只读] 统计 adump 文件数量（避免 rm 通配符触发 Argument list too long）
find /path/to/adump -maxdepth 1 -name '*.aud' | wc -l
```

### 2. `[变更]` 使用 `adrci` 规范清理（推荐首选）

通过 `adrci` 按类型与年龄（单位：分钟）清理，例如 `10080` = 7 天、`43200` = 30 天：

```bash
# [变更] 针对指定 RDBMS / CRS / ASM / TNSLSNR Home 依次清理（先设短保留期再 purge）
adrci exec="set homepath diag/rdbms/<db_unique>/<inst>; purge -age 10080 -type trace"
adrci exec="set homepath diag/rdbms/<db_unique>/<inst>; purge -age 10080 -type cdump"
adrci exec="set homepath diag/rdbms/<db_unique>/<inst>; purge -age 43200 -type incident"
adrci exec="set homepath diag/rdbms/<db_unique>/<inst>; purge -age 10080 -type alert"
adrci exec="set homepath diag/rdbms/<db_unique>/<inst>; purge -age 10080 -type utscdmp"

# [变更] 持久化调整 ADR 自动清理策略（默认 LONGP=8760h / SHORTP=720h）
adrci exec="set homepath diag/rdbms/<db_unique>/<inst>; set control (SHORTP_POLICY = 168, LONGP_POLICY = 720)"
```

> RAC 场景须分别对 `diag/crs/<host>/crs`、`diag/asm/+asm/<+ASMx>`、`diag/tnslsnr/<host>/<listener>` 重复检查并按需 purge，并**在所有节点逐一执行**。

### 3. `[变更]` 清理 `adump`（`.aud`）与超大静态文本日志

```bash
# [变更] 合规前提下删除超过 30 天的审计文件（避开 ARG_MAX，先 -print 抽样确认！）
find /path/to/adump -maxdepth 1 -type f -name '*.aud' -mtime +30 -print | head -n 20
find /path/to/adump -maxdepth 1 -type f -name '*.aud' -mtime +30 -delete

# [变更] 对仍在写入的超大 listener.log / alert.log（如文本日志）严禁直接 rm！
# 应先备份最近尾部，再用 truncate/清空句柄方式释放空间：
tail -n 20000 /path/to/listener.log > /tmp/listener.log.tail && cp /dev/null /path/to/listener.log
```

### 4. `[高危]` 禁止操作与风险警示

- `[高危]` **严禁**直接 `rm -rf` 删除整个 ADR 目录结构或正在写入的 `alert.log`/`listener.log`（会导致进程仍持有已删文件句柄，`df` 空间不释放且可能破坏诊断元数据）。
- `[高危]` 删除 `.aud` 审计文件前须确认满足企业安全合规与等保留存要求（必要时先归档压缩再清理）。
- `[高危]` 严禁未经确认直接停掉 `ora.crf`/CHM 或删除 Grid Home 下的非诊断二进制文件；调整 CHM 保留大小需通过 `oclumon manage` 官方命令操作。

## 输出格式规范

1. **官方文档查证结论与链接**。
2. **`[只读]` 磁盘与 ADR Home 盘点命令**（明确区分单机与 RAC 多节点）。
3. **`[变更]` 分步清理命令**（`adrci purge`、合规 `adump` 清理、在线大日志截断、保留策略固化）。
4. **`[高危]` 禁止事项与空间未释放复核**（`lsof +L1`）。

## 抓取失败降级声明

若 `db_official_doc_lookup` 返回超时、404 或未命中目标段落，须在回复开头如实注明「未能实时拉取官方文档原文，以下基于对应版本通行规范给出，执行前请本地复核」，严禁伪造官方链接或原文措辞。
