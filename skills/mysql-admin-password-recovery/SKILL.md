---
name: mysql-admin-password-recovery
description: "MySQL and MariaDB root password recovery for Access denied errors, login-path, skip-grant-tables, init-file reset, and Docker/Kubernetes single-volume safe reset."
---

# MySQL / MariaDB 管理员密码找回与重置（`mysql-admin-password-recovery`）

## 适用场景与路由边界

- **主触发场景**：
  - 忘记 MySQL / MariaDB `root` 密码、报 `ERROR 1045 (28000): Access denied for user 'root'`。
  - 使用 `mysql_config_editor` / `--login-path`、`--init-file` 或 `--skip-grant-tables` 重置管理员权限。
  - 本机 systemd 服务、Docker 容器、Kubernetes Pod/StatefulSet 环境下的安全密码重置。
- **边界与转交规则（防冲突）**：
  - 常规业务账号创建/赋权不触发本 Skill；语句卡死或锁等待转交 `mysql-stuck-statement-triage`。
  - 严格区分 `engine="mysql"` 与 `engine="mariadb"`，两者在密码重置语法与认证插件上存在差异。
  - **容器/K8s 红线**：**严禁**让第二个 MySQL/MariaDB 实例与运行中的原实例**并发挂载同一数据卷**（会瞬间损坏 InnoDB 表空间与 redo log）。

## 强制官方查证

给出重置命令前，必须先调用 `db_official_doc_lookup` 核对官方文档原文：

- **MySQL 场景**：
  - `engine="mysql"`, `directUrl="https://dev.mysql.com/doc/refman/8.0/en/resetting-permissions.html"`, `query="resetting permissions init-file skip-grant-tables"`（如用户指定 `8.4`，替换 URL 版本号）
- **MariaDB 场景**：
  - `engine="mariadb"`, `query="skip-grant-tables ALTER USER reset root password unix_socket"`

## 分级排障与修复 SOP

### 1. `[只读]` 环境与现有认证方式取证

先排查是否已有可用免密入口（如本地 `unix_socket`、`debian.cnf`、`my.cnf`、`login-path` 或 K8s Secret），**能不重启就不重启**：

```bash
# [只读] 确认实例类型、运行方式（systemd / Docker / K8s）与配置文件路径
mysql --version 2>/dev/null || mariadb --version
systemctl status mysqld mariadb 2>/dev/null | head -n 20
ps -ef | grep -E "mysqld|mariadbd" | grep -v grep

# [只读] 检查是否存在已保存的 login-path 或本地凭据文件
mysql_config_editor print --all 2>/dev/null
ls -la ~/.my.cnf /etc/mysql/debian.cnf 2>/dev/null

# [只读] K8s 环境先核对 Secret（不要明文贴出到工单/日志）
kubectl get secret -n <ns> | grep -iE "mysql|mariadb"
```

### 2. `[变更]` 首选方案：使用 `--init-file` 精确重置（无需长期开放免密）

准备临时 SQL 文件（权限 `600`，属主 `mysql`），**避免**公网暴露无密码窗口：

```sql
-- /var/lib/mysql-init/reset.sql (MySQL 8.0+ / MariaDB 10.4+)
ALTER USER 'root'@'localhost' IDENTIFIED BY '<强随机新密码>';
```

```bash
# [变更] 设置严格权限并确认仅本机可访问
install -o mysql -g mysql -m 0600 /path/to/reset.sql /var/tmp/mysql-reset.sql
```

- **本机 systemd**：先 `[变更]` 停止服务 → 带 `--init-file=/var/tmp/mysql-reset.sql` 启动一次完成改密 → 立即验证登录 → 停止并用正常配置重启 → 删除临时文件 `/var/tmp/mysql-reset.sql`。
- **Docker / K8s**：必须**先停止原容器/缩容 StatefulSet 到 0**（确保无第二进程占用同一 PVC/Volume），再以一次性维护容器或临时覆盖 args（挂载 `--init-file` 且不暴露服务端口）执行重置；完成后恢复正常启动参数与 Secret。

### 3. `[高危]` 备选方案：`--skip-grant-tables --skip-networking`

仅在 `--init-file` 不可用时使用，**必须同时加 `--skip-networking`**（或绑定 `127.0.0.1`），防止免密期间外部连入：

```bash
# [高危] 停库后以仅本地 socket + 跳过权限表模式启动（示例）
mysqld --skip-grant-tables --skip-networking &

# [高危] 进入后必须先 FLUSH PRIVILEGES 才能执行 ALTER USER
mysql -S /var/run/mysqld/mysqld.sock
```

```sql
-- [高危] 在维护连接中重置密码并刷新权限
FLUSH PRIVILEGES;
ALTER USER 'root'@'localhost' IDENTIFIED BY '<强随机新密码>';
FLUSH PRIVILEGES;
```

重置完成后**立即关闭维护进程**，以正常模式重新启动数据库，并使用新密码复核登录：

```bash
# [只读] 验证新密码生效且原密码/免密已被拒绝
mysql -u root -p -e "SELECT CURRENT_USER(), VERSION();"
# [变更] 清理临时 reset.sql 文件（若使用过）
shred -u /var/tmp/mysql-reset.sql 2>/dev/null || rm -f /var/tmp/mysql-reset.sql
```

### 4. `[高危]` 禁止事项与主从/集群提醒

- `[高危]` **严禁**单独开启 `--skip-grant-tables` 而不加 `--skip-networking`。
- `[高危]` **严禁**在 Docker/K8s 中让两个 MySQL/MariaDB 进程同时挂载同一个数据目录/PVC。
- `[高危]` 若为 Galera / Group Replication / MGR / 主从集群，先确认不会因重启引发异常切主；改密后同步更新监控、备份、连接池与 K8s Secret。

## 输出格式规范

1. **引擎与部署模式判定 + 官方查证链接**。
2. **`[只读]` 免密入口与环境取证命令**。
3. **`[变更]` 推荐 `--init-file` 重置流程**（区分本机 / Docker / K8s）。
4. **`[高危]` `--skip-grant-tables` 兜底方案、安全红线与清理复核步骤**。

## 抓取失败降级声明

若 `db_official_doc_lookup` 返回超时、404 或未命中目标段落，须在回复开头如实注明「未能实时拉取官方文档原文，以下基于对应版本通行规范给出，执行前请本地复核」，严禁伪造官方链接或原文措辞。
