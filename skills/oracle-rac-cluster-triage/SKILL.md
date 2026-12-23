---
name: oracle-rac-cluster-triage
description: "Oracle RAC cluster triage for node eviction, GI/CRS/OHASD/CSSD startup failures, OCR/Voting Disk loss, private interconnect heartbeat issues, SCAN/VIP failover, and crsctl/oclumon diagnostics."
---

# Oracle RAC 集群故障与节点驱逐排查（`oracle-rac-cluster-triage`）

## 适用场景与路由边界

- **主触发场景**：
  - RAC 节点突发驱逐（Eviction / Node Reboot / Fence）。
  - Grid Infrastructure（GI）、CRS、OHASD、OCSSD、CRSD 无法启动或资源 `OFFLINE` / `INTERMEDIATE`。
  - OCR / Voting Disk 丢失或访问超时、私网心跳丢包中断、SCAN / VIP 漂移或解析异常。
- **边界与转交规则（防冲突）**：
  - **集群健康运行**，但仅出现跨节点 `gc` 等待高、私网 MTU/性能慢、`GV$` 全局锁或 ASM 磁盘组 `ORA-15xxx` / Rebalance 问题：**转交** `oracle-rac-gc-asm-triage`。
  - 诊断目录 `diag/crs` 占满根分区/GI 分区引发异常时，联动 `oracle-diag-file-cleanup`。

## 强制官方查证

输出修复步骤前，必须调用 `db_official_doc_lookup` 核对官方文档原文：

1. 集群启停/驱逐机制：`engine="oracle"`, `book="cwadd"`, `query="CSSD node eviction misscount disktimeout"`
2. 涉及具体 `CRS-`、`PRCR-`、`PROC-`、`CLSR-` 错误码：`engine="oracle"`, `book="errmg"`, `query="<实际错误码>"`
3. OCR/Voting Disk 或 SCAN/VIP 排查：`engine="oracle"`, `book="cwadd"`, `query="OCR Voting Disk SCAN VIP troubleshoot"`

## 分级排障与修复 SOP

### 1. `[只读]` 集群健康态与资源快照（在存活节点及故障节点分别采集）

```bash
# [只读] 检查 GI/OHASD/CRS 核心进程与资源状态
crsctl check crs
crsctl check cluster -all
crsctl stat res -t
crsctl stat res -t -init
```

```bash
# [只读] 检查 OCR / Voting Disk、私网接口与 SCAN/VIP 配置
ocrcheck
crsctl query css votedisk
oifcfg getif
srvctl status scan
srvctl status scan_listener
srvctl config scan
srvctl status vip -node <node_name>
```

### 2. `[只读]` 节点驱逐时间线与根因取证

围绕节点重启/驱逐前 10 分钟对齐 OS、OCSSD、OHASD、GIPCD 与 CHM 日志：

```bash
# [只读] 查看集群告警日志与 CSSD 心跳超时日志
tail -n 200 "$GRID_BASE"/diag/crs/$(hostname -s)/crs/trace/alert.log
grep -E "evict|fence|misscount|disktimeout|reboot|CSSD" \
  "$GRID_BASE"/diag/crs/$(hostname -s)/crs/trace/ocssd.trc | tail -n 100

# [只读] OS 层确认是否为 OOM、CPU 饿死、磁盘 I/O Hang 或 NIC Down
last reboot | head -n 10
journalctl --list-boots
dmesg -T | grep -iE "oom|killed|hung_task|link down|watchdog|nvme|scsi" | tail -n 50

# [只读] 核对当前 CSS 超时参数（misscount / disktimeout / reboot_time）
crsctl get css misscount
crsctl get css disktimeout
```

### 3. `[变更]` 常见非破坏性恢复动作

- **私网/VIP/SCAN 异常**：确认 DNS 解析、私网交换机端口、ARP/路由、防火墙与 `oifcfg` 一致后，按官方命令核对并启停监听/VIP（避开业务高峰）：
  ```bash
  # [变更] 仅在定位清楚后重启指定节点的 SCAN 监听或资源
  srvctl start scan_listener -scannumber <n>
  srvctl relocate scan_listener -scannumber <n> -node <healthy_node>
  ```
- **GI 服务受控启停**（确认无其他活动故障且节点已完成文件系统与磁盘检查）：
  ```bash
  # [变更] 单节点启动 CRS（仅在故障节点修复底层 OS/网络/磁盘问题后）
  crsctl start crs
  ```

### 4. `[高危]` 严禁盲目操作清单

- `[高危]` **严禁**未经根因定位就随意调大 `misscount`/`disktimeout` 掩盖心跳丢包或存储 I/O 卡顿（会拉长脑裂检测与业务冻结时间）。
- `[高危]` **严禁**在未确认 OCR 有效备份的情况下执行 `ocrconfig -restore` 或 `crsctl replace votedisk`；严禁在存活节点在线时强行 `crsctl stop crs -f` 导致多节点连锁重启。
- `[高危]` 涉及 `rootcrs.sh -deconfig` 或剔除/重加节点属于破坏性变更，必须先备份 OCR/Voting 及集群配置并走正式变更审批。

## 输出格式规范

1. **官方查证依据与链接**（包含 `cwadd` / `errmg` 引用）。
2. **`[只读]` 取证矩阵**：区分 CRS 状态、OCR/Voting、私网心跳、OS 饿死/OOM、SCAN/VIP。
3. **驱逐/故障时间线判定**：明确指出最可能的触发源（网络心跳 / 存储 Voting / OS 资源枯竭 / 守护进程异常）。
4. **`[变更]` / `[高危]` 修复与回滚方案**。

## 抓取失败降级声明

若 `db_official_doc_lookup` 返回超时、404 或未命中目标段落，须在回复开头如实注明「未能实时拉取官方文档原文，以下基于对应版本通行规范给出，执行前请本地复核」，严禁伪造官方链接或原文措辞。
