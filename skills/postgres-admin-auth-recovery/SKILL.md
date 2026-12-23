---
name: postgres-admin-auth-recovery
description: "PostgreSQL postgres password recovery and pg_hba.conf lockout troubleshooting with peer auth, pg_reload_conf hot reload (no restart), and Docker/Kubernetes/Patroni/CNPG safe recovery."
---

# PostgreSQL 管理员密码找回与 `pg_hba.conf` 恢复（`postgres-admin-auth-recovery`）

## 适用场景与路由边界

- **主触发场景**：
  - 忘记 `postgres` 超级用户密码、报 `password authentication failed` 或 `no pg_hba.conf entry`。
  - `pg_hba.conf` 误配导致管理连接被锁死。
  - 本机 Linux/macOS、Docker、Kubernetes、Patroni 或 CloudNativePG（CNPG）环境下的安全认证恢复。
- **边界与转交规则（防冲突）**：
  - 锁等待或 SQL 卡死转交 `postgres-lock-and-stuck-triage`；`pg_wal` 满盘转交 `postgres-wal-disk-cleanup`。
  - **强制安全原则**：优先利用本地 `peer` 认证与 `pg_hba.conf` **热加载（免重启）**；**严禁**配置 `host all all 0.0.0.0/0 trust` 或 `::/0 trust`。

## 强制官方查证

给出认证修改步骤前，必须先调用 `db_official_doc_lookup` 核对官方文档原文：

1. `pg_hba.conf` 与 `peer`/`scram-sha-256` 规则：`engine="postgres"`, `directUrl="https://www.postgresql.org/docs/16/auth-pg-hba-conf.html"`, `query="pg_hba.conf peer scram-sha-256 reload"`（按用户指定主版本替换 `/16/`）
2. `ALTER ROLE` 修改密码：`engine="postgres"`, `directUrl="https://www.postgresql.org/docs/16/sql-alterrole.html"`, `query="ALTER ROLE PASSWORD"`

## 分级排障与修复 SOP

### 1. `[只读]` 识别部署架构、配置路径与现有认证入口

```bash
# [只读] 检查本机/容器/K8s 部署形态（Patroni / CNPG / 裸机不可混用改配置方式）
ps -ef | grep -E "postgres|patroni" | grep -v grep
kubectl get cluster,pod -A 2>/dev/null | grep -iE "postgres|cnpg|patroni" | head -n 20

# [只读] 优先尝试本机 Unix Socket peer 登录（默认常直接免密成功，无需改文件或重启）
sudo -u postgres psql -c "SELECT current_user, inet_server_addr(), version();"
sudo -u postgres psql -c "SHOW hba_file; SHOW password_encryption;"

# [只读] 检查当前有效 pg_hba.conf 规则（排除注释与空行）
grep -vE '^\s*(#|$)' /path/to/pg_hba.conf
```

### 2. `[变更]` 优先方案 A：本机 `peer` 免密直接改密（零停机、不改 `pg_hba.conf`）

```sql
-- [变更] 通过本地 postgres 系统用户执行 psql 进入后修改密码（使用 scram-sha-256）
ALTER ROLE postgres WITH PASSWORD '<强随机新密码>';
```

### 3. `[变更]` 方案 B：临时本地 `local peer` 恢复 + 热加载（免重启）

若 `pg_hba.conf` 已把本地 `postgres` 也改为 `md5`/`scram-sha-256` 导致锁死：

1. `[变更]` **先备份**原文件：`cp -p /path/to/pg_hba.conf /path/to/pg_hba.conf.bak.$(date +%F_%H%M%S)`
2. `[变更]` 仅在文件**最顶部**临时插入一条**纯本地 Unix socket** 规则（**绝不加 `0.0.0.0/0`**）：
   ```text
   # 临时恢复用，改密完成后必须立即移除！
   local   all   postgres   peer
   ```
3. `[变更]` **热加载配置（无需重启数据库）**：
   ```bash
   # [变更] 任选一种方式通知 postmaster 重载 pg_hba.conf
   sudo -u postgres pg_ctl reload -D "$PGDATA"
   # 或：systemctl reload postgresql
   ```
4. `[变更]` 本地 `sudo -u postgres psql` 登录并执行 `ALTER ROLE postgres WITH PASSWORD '<强随机新密码>';`。
5. `[变更]` **立即恢复原 `pg_hba.conf`** 并再次执行热加载；通过 TCP 验证新密码可用且未授权连接被拒绝。

### 4. `[变更]` Docker / K8s / Patroni / CNPG 场景注意点

- **Docker**：通过 `docker exec -u postgres <container> psql` 走本地 socket 重置，避免直接编辑挂载卷造成权限错乱。
- **Patroni / CNPG 等 Operator 托管集群**：**不要手动直改容器内 `pg_hba.conf`**（会被 Patroni/Operator 自动覆盖回滚！）；应通过 `patronictl edit-config` 或更新 K8s Secret / CRD 声明并同步检查托管凭据轮换机制。

### 5. `[高危]` 安全红线

- `[高危]` **严禁**添加 `host all all 0.0.0.0/0 trust` 或 `host all all ::/0 trust`，也禁止遗留任何临时 `trust` 行未清理。
- `[高危]` 使用 `psql` 改密时，避免在 shell 命令行参数里明文写密码（会进入 `.bash_history` 与 `ps`）；交互式 `\password postgres` 或从受限权限文件/Secret 读取更安全。
- `[高危]` 修改 `pg_hba.conf` 前务必确认文件末尾无语法错误，重载后立刻查 `pg_hba_file_rules` 验证 `error` 列为空。

```sql
-- [只读] 复核重载后的 pg_hba.conf 无语法错误
SELECT line_number, type, database, user_name, address, auth_method, error
FROM pg_hba_file_rules
WHERE error IS NOT NULL;
```

## 输出格式规范

1. **部署形态判定与官方查证链接**（`auth-pg-hba-conf.html` / `sql-alterrole.html`）。
2. **`[只读]` 取证与 `peer` 免密探测命令**。
3. **`[变更]` 免重启热加载恢复步骤**（备份 → 顶部最小化本地规则 → reload → 改密 → 立即还原并 reload）。
4. **`[高危]` 安全红线与 Operator 托管防覆盖提醒**（复核 `pg_hba_file_rules`）。

## 抓取失败降级声明

若 `db_official_doc_lookup` 返回超时、404 或未命中目标段落，须在回复开头如实注明「未能实时拉取官方文档原文，以下基于对应版本通行规范给出，执行前请本地复核」，严禁伪造官方链接或原文措辞。
