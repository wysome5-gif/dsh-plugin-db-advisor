---
name: oracle-official-lookup
description: "Oracle error code lookup for ORA-, TNS-, RMAN-, CRS-, PRCR-, PROC-, CLSR- errors using docs.oracle.com Database Error Messages (errmg). Covers exact Cause/Action verification and routing to specialized RAC, index, ASM, or diag cleanup runbooks."
---

# Oracle 官方错误码定向查证（`oracle-official-lookup`）

## 适用场景与路由边界

- **主触发场景**：查询 `ORA-`、`TNS-`、`RMAN-`、`CRS-`、`PRCR-`、`PROC-`、`CLSR-` 等标准 Oracle 错误码的官方定义、触发原因（Cause）与处置建议（Action）。
- **边界与转交规则（防冲突）**：
  - `ORA-08104`（在线索引重建残留清理）：**转交** `oracle-index-maintenance`，不要只停留在错误码解释。
  - 节点驱逐、GI/CRS/OHASD/CSSD 无法启动、OCR/Voting Disk 或 SCAN/VIP 异常：**联动/转交** `oracle-rac-cluster-triage`。
  - `ORA-15xxx`（ASM 磁盘组无法 Mount、空间、Rebalance）或跨节点 `gc` 等待：**联动/转交** `oracle-rac-gc-asm-triage`。
  - 审计满盘（`adump`）、ADR / `alert.log` / trace 爆盘：**联动/转交** `oracle-diag-file-cleanup`。

## 强制官方查证

给出任何结论或修复命令前，必须先调用 `db_official_doc_lookup` 核对官方错误码原文：

- `engine`: `"oracle"`
- `book`: `"errmg"`
- `query`: 仅传标准英文错误码（如 `"ORA-01555"`、`"TNS-12541"`、`"RMAN-06054"`、`"CRS-5017"`、`"PRCR-1079"`）
- `version`: 用户指定的主版本（如 `"19"`、`"21"`、`"23"`），未指定则省略使用默认 `"19"`。

如错误码涉及特定参数或包（如 `DBMS_REPAIR`、`UNDO_RETENTION`），可追加一次查证（`book="refrn"` 或 `book="arpls"`），检索词必须为英文官方术语。

## 分级排障与修复 SOP

### 1. `[只读]` 上下文取证

先收集错误发生时间、完整错误堆栈及受影响组件，严禁只凭单一错误号盲目变更：

```sql
-- [只读] 确认数据库版本、实例状态与角色（单机 / RAC）
SELECT instance_name, host_name, version, status, database_status FROM gv$instance;
SELECT dbid, name, open_mode, database_role, log_mode FROM v$database;
```

```bash
# [只读] 检索 alert 日志或集群日志中的完整错误栈（替换实际 ADR 路径）
adrci exec="show alert -tail 100" | grep -E "ORA-|TNS-|RMAN-" -C 3
# CRS/PRCR/CLSR 错误优先检查 GI 侧日志
crsctl stat res -t
```

### 2. `[只读]` 核对官方 Cause / Action 并分类

- 逐条对照 `db_official_doc_lookup` 返回的 **Cause** 与 **Action**，结合现场日志排除误判（例如 `ORA-01555` 需区分 undo 不足与长查询/LOB 保留期问题；`TNS-12541` 需区分监听未启与地址/防火墙阻断）。
- 若命中边界转交场景，立即按对应专业 Skill 的完整 SOP 展开。

### 3. `[变更]` / `[高危]` 最小影响修复

- `[变更]` 优先给出官方 Action 中可逆、低风险的参数/对象调整方案，明确回滚方式。
- `[高危]` 涉及隐含参数（`_` 开头）、数据文件/控制文件重建、强制 `RESETLOGS`、`DROP` 对象或重启生产实例时，必须显式标注 `[高危]`、说明停机与数据风险，并要求先完成有效备份与业务确认。

## 输出格式规范

1. **官方错误码摘要**：错误码、版本、官方来源 URL、Cause 与 Action 要点。
2. **`[只读]` 取证命令**：收集现场上下文所需的 SQL / CLI。
3. **`[变更]` / `[高危]` 修复建议**：分步命令、前置检查与回滚要点。
4. **跨 Skill 联动提示**：如有必要，说明转交的具体领域与下一步排查点。

## 抓取失败降级声明

若 `db_official_doc_lookup` 返回超时、404 或未命中目标段落，须在回复开头如实注明「未能实时拉取官方文档原文，以下基于对应版本通行规范给出，执行前请本地复核」，严禁伪造官方链接或原文措辞。
