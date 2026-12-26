---
title: MySQL 中 redo log、undo log、binlog 的关系与区别
navTitle: 三大日志的关系与区别
category: MySQL
order: 11
slug: mysql-redo-undo-binlog
description: 逐项拆解 redo log、undo log、binlog 的职责、记录格式、写入与刷盘时机，讲清两阶段提交下三者如何配合，以及生产参数与故障恢复的核对清单
---

# MySQL 中 redo log、undo log、binlog 的关系与区别

> **适用场景**：被问到「redo log 和 binlog 有什么区别」「为什么需要两阶段提交」「崩溃后数据怎么恢复」「`innodb_flush_log_at_trx_commit` 和 `sync_binlog` 到底控制什么」时。
> **一句话结论**：**redo log 管持久性（崩溃恢复）、undo log 管原子性与多版本读（回滚 + MVCC）、binlog 管复制与按时间点恢复**；前两者是 InnoDB 引擎层日志，binlog 是 MySQL Server 层日志。三者通过「内部两阶段提交」绑定成一致的整体。

## 目录

- [1. 七种日志的全景定位](#1-七种日志的全景定位)
- [2. 重做日志（redo log）](#2-重做日志redo-log)
- [3. 回滚日志（undo log）](#3-回滚日志undo-log)
- [4. 二进制日志（binlog）](#4-二进制日志binlog)
- [5. 三者的关系与区别](#5-三者的关系与区别)
- [6. 两阶段提交：三者如何协作](#6-两阶段提交三者如何协作)
- [7. 崩溃恢复：三种崩溃时刻分别怎么处理](#7-崩溃恢复三种崩溃时刻分别怎么处理)
- [8. 生产参数与实践建议](#8-生产参数与实践建议)
- [9. 速查对照与自查清单](#9-速查对照与自查清单)
- [10. 一句话总结](#10-一句话总结)

---

## 1. 七种日志的全景定位

MySQL 中常见的日志有七种：

| 日志 | 归属层 | 主要用途 | 是否与事务强相关 |
| :--- | :--- | :--- | :--- |
| **redo log** | InnoDB 引擎层 | 崩溃恢复，保证持久性（Durability） | 是 |
| **undo log** | InnoDB 引擎层 | 回滚事务，保证原子性（Atomicity）；MVCC 一致性读 | 是 |
| **binlog** | MySQL Server 层 | 主从复制、按时间点恢复（PITR） | 是 |
| **relay log** | 从库 Server 层 | 存放从主库接收到的 binlog 事件，供从库重放 | 间接（复制链路） |
| **error log** | Server 层 | 启动/停止/崩溃/错误诊断 | 否 |
| **slow query log** | Server 层 | 记录超过阈值的慢 SQL，用于性能治理 | 否 |
| **general log** | Server 层 | 记录所有到达服务器的语句，排障用，生产慎开 | 否 |

> **定位提示**：面试与实战中反复被问的只有前三者。它们的共同点是**事务提交路径上都会经过**，区别在于「为谁服务」——redo/undo 服务 InnoDB 自身的一致性，binlog 服务复制与备份恢复。

## 2. 重做日志（redo log）

### 2.1 作用

确保事务的**持久性（Durability）**，具体解决「一个担心」与「一个矛盾」：

- **一个担心**：MySQL 修改数据时，先改内存中的 Buffer Pool（数据页），脏页不会立刻回写磁盘。如果还没落盘就断电，已提交事务就丢了。
- **一个矛盾**：如果每次提交都直接把数据页刷盘，随机 I/O 代价太高。InnoDB 的做法是**先顺序写 redo log，再异步刷数据页（WAL，Write-Ahead Logging）**。

重启时，InnoDB 重放 redo log 中尚未反映到数据文件的修改，把数据页恢复到崩溃前的状态。

> **关键认知**：redo log 只保证「**已提交的事务不丢**」；未提交事务的修改在恢复时会被回滚（依据 undo log），而不是被重放成已提交。

### 2.2 内容与特性

| 维度 | 说明 |
| :--- | :--- |
| 日志类型 | 物理日志：记录「**哪个数据页的哪个偏移做了什么修改**」，不是原始 SQL 语句 |
| 写入方式 | 顺序追加，文件组循环使用；checkpoint 推进后，最旧的日志空间可被覆盖 |
| 产出时机 | 事务执行过程中就开始产生（语句级写入），而不是等到 commit 才一次性写入 |
| 写入粒度 | 最小单位是 redo log record（一条记录对应一次低级修改）；LSN（日志序列号）单调递增，是 redo log 与数据页之间的对账凭证 |

### 2.3 刷盘机制

写入链路分三段：**InnoDB log buffer → 操作系统页缓存（write）→ 磁盘（fsync）**。`innodb_log_buffer_size` 默认 **16MB**，缓冲区内容会在以下时机刷出：

| 触发条件 | 说明 |
| :--- | :--- |
| **事务提交** | 由 `innodb_flush_log_at_trx_commit` 控制：`1`（默认）每次提交都刷盘；`0` 提交不刷，交由后台每秒刷新；`2` 提交时只 write 到操作系统缓存，由操作系统决定何时落盘 |
| **定时刷新** | 后台线程约每秒将 log buffer 刷到磁盘（由 `innodb_flush_log_at_timeout` 控制，默认 1 秒） |
| **缓冲区不足** | 当 log buffer 剩余空间不足一半时，触发主动刷出，腾出空间 |

> **为什么大事务提交（commit）看起来依然很快？**
> 因为事务尚未提交时，InnoDB 执行过程中就会周期性地把 log buffer 刷出一部分；到真正 `commit` 时，该事务大部分 redo 已经落盘，`commit` 阶段只需把剩余少量 redo 写入并等待一次 fsync 完成，因此等待时间相对短。
> **但代价并未消失，只是被提前承担了**：`commit` 仍然必须确保该事务全部 redo 落盘后才算提交成功，且执行期提前刷盘往往把大段顺序写拆成了多次小 I/O；再加上大事务会拉长锁持有时间、撑大 binlog、拖慢从库回放——所以生产上仍应拆分大事务。

`innodb_flush_log_at_trx_commit` 三值对比：

| 取值 | 提交时行为 | 每秒刷新 | 崩溃后果 |
| :--- | :--- | :--- | :--- |
| **1（默认）** | write + fsync | 有 | 已提交事务不丢（受硬件缓存欺骗影响时除外） |
| **0** | 不写、不刷 | 有 | 最多丢约 1 秒内已提交事务 |
| **2** | 只 write 到 OS 缓存 | 由 OS 决定 | MySQL 进程崩溃不丢；**机器断电/宕机**最多丢约 1 秒 |

### 2.4 相关物理文件与参数

| 版本 | 文件与目录 | 关键参数 |
| :--- | :--- | :--- |
| MySQL 5.7 ~ 8.0.29 | 数据目录下的 `ib_logfile0`、`ib_logfile1` | `innodb_log_file_size`（单文件大小）、`innodb_log_files_in_group`（文件个数，默认 2） |
| **MySQL 8.0.30+** | 数据目录下的 `#innodb_redo/`，其中的 `#ib_redoN` 为活跃文件、`#ib_redoN_tmp` 为备用文件 | `innodb_redo_log_capacity`（**总容量，默认 100MB**，可在线调整）；`innodb_log_file_size` 与 `innodb_log_files_in_group` 已标记废弃 |

补充说明：

- `innodb_log_group_home_dir`：指定 redo log 所在目录（默认 `./`，即数据目录）；8.0.30+ 下 redo 文件位于该目录的 `#innodb_redo` 子目录中。
- **8.0.30+ 的文件个数固定为 32 个**，每个文件约为总容量的 1/32（`innodb_redo_log_capacity / 32`），不再通过「加文件」来扩容。
- `innodb_redo_log_capacity` 与旧参数**同时配置时以它为准；同时设置旧参数时它们会被忽略**。若只配置了旧参数，则容量按 `innodb_log_files_in_group × innodb_log_file_size` 折算。
- 查看当前状态：

```sql
-- 8.0.30+：查看 redo 文件布局与 LSN 区间
SELECT FILE_ID, FILE_NAME, START_LSN, END_LSN
FROM performance_schema.innodb_redo_log_files;

SHOW VARIABLES LIKE 'innodb_redo_log_capacity';
SHOW STATUS LIKE 'Innodb_redo_log%';
```

> **容量不是越大越好**：redo 空间越大，checkpoint 越少推数据页、写入越平滑，但崩溃恢复需要重放的范围也越大、恢复越慢。8.0.30+ 默认 100MB 对写入较重的库偏小，生产中通常需评估调整。

## 3. 回滚日志（undo log）

### 3.1 作用

| 作用 | 说明 |
| :--- | :--- |
| **保证原子性（Atomicity）** | 保存修改前的数据版本。事务执行 `ROLLBACK` 或异常失败时，依据 undo 记录**反向补偿**，把数据改回原样 |
| **支撑 MVCC 一致性读** | 快照读需要「旧版本数据」，InnoDB 沿 undo 版本链回溯出对当前 Read View 可见的行版本 |

> **容易答错的一点**：undo log 不是把原始 SQL 再执行一遍，而是**逻辑日志**——记录的是「如何把这次修改撤销」的逆操作（例如 `INSERT` 对应一条删除标记，`UPDATE` 记录旧值），由 InnoDB 内部解析执行。

### 3.2 内容与特性

| 维度 | 说明 |
| :--- | :--- |
| 日志类型 | **逻辑日志**（记录逆操作），不是物理页镜像 |
| 记录内容 | 对聚簇索引记录修改前的位置信息与旧值片段；`INSERT` 与 `UPDATE/DELETE` 的 undo 类型不同（insert undo / update undo） |
| 与事务的关系 | 每个读写事务**按需分配** undo log 段；读事务本身不写 undo |
| 生命周期 | **事务提交后并不立即删除**——只要还有更早的 Read View 可能需要这段历史，就必须保留，直到没有任何快照依赖它，才由 **purge 线程**回收 |

### 3.3 物理存放与回收

- undo 记录存放在 **undo 表空间**（undo tablespace，默认位于数据目录，8.0+ 支持独立目录 `innodb_undo_directory`）中，以 **undo segment → rollback segment → undo slot** 的层级管理。
- **undo 的持久性同样由 redo 兜底**：undo 页在内存中的修改与数据页一样会产生 redo log；事务提交后，undo 页是否还保留取决于历史 Read View，最终由 purge 回收空间。
- MySQL 8.0 默认创建 2 个 undo 表空间，可通过 `CREATE UNDO TABLESPACE` 新增。
- 回收由后台 **purge 线程**负责；**长事务**会让最早的 Read View 一直不关闭，导致 undo 无法回收、历史版本堆积，表现为表空间膨胀、查询变慢：

```sql
-- 查看 InnoDB 事务与 undo 概况（关注长事务与 history list length）
SHOW ENGINE INNODB STATUS\G
```

### 3.4 相关参数

| 参数 | 作用 |
| :--- | :--- |
| `innodb_undo_tablespaces` | undo 表空间数量（**5.7 可用；8.0 已移除该变量**，改由 `CREATE UNDO TABLESPACE` 管理） |
| `innodb_rollback_segments` | 每个 undo 表空间中的 rollback segment 数量（默认 128） |
| `innodb_max_undo_log_size` | 单个 undo 表空间超过该大小后触发 truncate 回收（默认 1GB） |
| `innodb_purge_threads` | purge 线程数（默认 4） |

## 4. 二进制日志（binlog）

### 4.1 作用

| 作用 | 说明 |
| :--- | :--- |
| **主从复制** | 主库把 binlog 发送给从库，从库写入 relay log 后重放 |
| **按时间点恢复（PITR）** | 全量备份 + 重放备份点之后的 binlog，恢复误删、误改 |
| **审计** | 记录所有数据变更事件，可解析出操作序列 |

> binlog 是 **MySQL Server 层**的日志，**所有存储引擎共用**，这也是它区别于 redo/undo 的核心特征之一。

### 4.2 内容与格式

binlog 是**逻辑日志**，记录的是「造成数据变更的事件」，有三种格式：

| 格式 | 记录内容 | 优点 | 缺点 |
| :--- | :--- | :--- | :--- |
| `STATEMENT` | 原始 SQL 语句（加上执行上下文） | 日志小 | 含 `UUID()`、`NOW()` 等非确定函数时主从不一致 |
| `ROW` | 每行变更前后的值 | 主从一致，可做数据恢复 | 日志量大，需留意大事务与批量更新的体积 |
| `MIXED` | 默认 `STATEMENT`，非确定语句自动切换 `ROW` | 折中 | 行为不易预测 |

**生产默认推荐 `ROW`**。8.0 默认 `binlog_format = ROW`，`binlog_row_image = FULL`（完整前后镜像）；可改为 `MINIMAL` 削减日志量，但需确认下游审计与恢复工具能接受。

### 4.3 写入与刷盘时机

| 维度 | 说明 |
| :--- | :--- |
| 写入时机 | 事务执行期间先写进线程私有的 **binlog cache**（`binlog_cache_size` 控制，超限落临时文件）；**事务提交时**再把整个事务一次性写入 binlog 文件 |
| 写入位置（时序） | binlog 在事务提交完成之前、锁释放之前写入，保证日志顺序与提交顺序一致 |
| 刷盘控制 | `sync_binlog`：`1`（8.0 默认）每次提交都 fsync；`N` 每 N 次提交组 fsync 一次；`0` 只 write 不 fsync，交给操作系统 |
| 文件组织 | `binlog.000001` 之类的文件 + `.index` 索引文件；单个文件达到 `max_binlog_size` 或执行 `FLUSH LOGS` 时切换 |
| 默认开关 | MySQL 8.0 默认开启（`log_bin=ON`）；手动初始化方式或自定义配置可能影响默认值，以 `SHOW VARIABLES LIKE 'log_bin'` 为准 |
| 数据清理 | 用 `PURGE BINARY LOGS TO '文件名'` 安全清理；不要手工 `rm` 正在使用的 binlog |

### 4.4 相关参数

| 参数 | 作用 |
| :--- | :--- |
| `log_bin` | 是否开启二进制日志（MySQL 8.0 默认开启） |
| `binlog_format` | 记录格式，`ROW` / `STATEMENT` / `MIXED` |
| `sync_binlog` | 刷盘方式，默认 `1`（最安全也最慢） |
| `max_binlog_size` | 单文件大小上限（默认 1GB，大事务可能超出） |
| `binlog_expire_logs_seconds` | binlog 保留时长（8.0 默认 30 天，按容量与磁盘评估） |
| `binlog_cache_size` | 事务 binlog 缓存大小 |
| `binlog_group_commit_sync_delay` | 组提交延迟等待，用微小延迟换取更多事务合并 fsync |

> **`log_bin` 默认值的精确边界**（官方手册 7.4.4 *The Binary Log* 原文）：二进制日志默认启用（`log_bin=ON`），例外是「**手动调用 `mysqld --initialize` 或 `--initialize-insecure` 初始化数据目录**」时默认禁用；若初始化时显式指定 `--log-bin`，则按选项先后顺序以后者为准（显式 `--log-bin` 即可开启）。另外，部分发行版打包配置或 `--skip-log-bin` / `--disable-log-bin` 也会关闭它——所以生产判断永远以运行时 `SHOW VARIABLES LIKE 'log_bin'` 为准。

## 5. 三者的关系与区别

### 5.1 一张表看清差异

| 对比维度 | redo log | undo log | binlog |
| :--- | :--- | :--- | :--- |
| **归属** | InnoDB 引擎层 | InnoDB 引擎层 | MySQL Server 层 |
| **主要职责** | 崩溃恢复，保证**持久性** | 回滚，保证**原子性**；支撑 MVCC | 复制、PITR、审计 |
| **日志类型** | 物理日志（页的修改） | 逻辑日志（逆操作） | 逻辑日志（数据变更事件） |
| **记录内容** | 某页某偏移被如何修改 | 修改前的版本/撤销方式 | 行变更前像后像或 SQL |
| **产生时机** | 事务执行过程中 | 事务执行过程中 | 事务提交时（先缓存后写入） |
| **刷盘/持久化** | 循环追加，LSN 推进，checkpoint 回收 | undo 页本身的修改同样产生 redo，持久性由 redo 兜底；空间由 purge 回收 | 顺序追加，按 `sync_binlog` 刷盘，按保留策略清理 |
| **是否可关闭** | 不可关闭（生产） | 不可关闭 | 可关闭（但生产不应关闭） |
| **能否单独用于恢复** | 能（崩溃恢复） | 不能单独全库恢复 | 能（PITR，需配合全量备份） |
| **是否跨存储引擎** | InnoDB 专属 | InnoDB 专属 | 所有引擎共用 |

### 5.2 一句话记忆

- **redo log：往里写，防丢**
- **undo log：往回退，防脏**
- **binlog：往外发，防丢历史**

### 5.3 常见混淆点

1. **「物理日志 / 逻辑日志」不等于「数据自己会怎样」**：redo 是物理层面记录页修改，但它能重放的前提是数据页结构稳定；undo 与 binlog 是逻辑层面记录变更语义。
2. **「redo 记录修改后，undo 是否多余」**：不多余。redo 让已提交事务「不丢失」，undo 让未提交事务「不留痕」并提供旧版本读，两者职责互补。
3. **「binlog 不写，能不能只靠 redo 做主从」**：不能。redo 是循环复用的页级日志，没有提交边界、会覆盖旧数据，无法满足复制与 PITR 需要；binlog 是只追加的记录流，两者服务对象不同。

## 6. 两阶段提交：三者如何协作

### 6.1 为什么必须两阶段提交

提交一个事务要同时更新两份物理视图：**InnoDB 的 redo log + 数据页（引擎内）** 和 **Server 层的 binlog**。如果两者各自独立提交，任何一个时间点崩溃都会导致「数据页与 binlog 不一致」：

- 先写 binlog 再提交 redo：binlog 有记录但数据页未提交 → 从库重放后**多出一条数据**；
- 先提交 redo 再写 binlog：数据页已提交但 binlog 无记录 → 从库少一条数据，且 PITR 丢失。

### 6.2 标准提交流程

```
事务执行阶段
  ├─ 修改 Buffer Pool 数据页（脏页）
  ├─ 写 undo log（供回滚与 MVCC）
  ├─ 写 redo log buffer（可能周期性刷盘）
  └─ 写 binlog cache

COMMIT 触发两阶段提交
  ┌─ Prepare 阶段（InnoDB 内部）
  │    redo log 写入 prepare 标记并刷盘（WAL 落实）
  ├─ 写 binlog 阶段（Server 层）
  │    把 binlog cache 中的整个事务写入 binlog 文件并刷盘
  └─ Commit 阶段（InnoDB 内部）
       redo log 写入 commit 标记；释放锁；返回客户端
```

> **补充（两阶段提交内部细节）**：在 5.7 及 8.0 中，两阶段提交与组提交协同工作，redo 的 commit 标记通常在 binlog 落盘之后才写入；`binlog_order_commits`（默认开启）保证事务按 binlog 写入顺序完成提交，从而让 binlog 与数据页顺序一致。

> **关键理解**：这里的「两阶段提交」是 MySQL 内部的**隐式两阶段提交**，由事务管理器协调，应用无感知，不要与分布式事务里的 **XA 两阶段提交** 混淆。

### 6.3 组提交与性能

逐事务 fsync 的成本极高。MySQL 5.6 起引入**组提交（Group Commit）**：把 Prepare、binlog fsync、Commit 拆成三个队列，由「组长」事务代为合并刷盘，组内其余事务共享这次 fsync。`binlog_group_commit_sync_delay` 与 `binlog_group_commit_sync_no_delay_count` 可进一步在吞吐与延迟间权衡。

### 6.4 实现与参数视角

- 两阶段提交的状态记录在 redo log 的 **prepare 标记**中；binlog 中带事务的 **XID**，这是恢复时对账的凭证。
- MySQL **5.7** 中由 `innodb_support_xa` 控制，**默认 `ON`**（但可关闭，关闭后崩溃可能导致 binlog 与数据页不一致）；**8.0 移除了该参数，始终开启**。
- 双 1 配置（`innodb_flush_log_at_trx_commit=1` + `sync_binlog=1`）是两阶段提交落盘的参数基础。

## 7. 崩溃恢复：三种崩溃时刻分别怎么处理

恢复流程（MySQL 8.0）：

1. **InnoDB 阶段（引擎内）**：先完成 redo log **前滚（roll-forward）**，把崩溃前已写入 redo 的数据页修改重放回 Buffer Pool；随后回滚**未提交且未进入 XA PREPARE 状态**的事务（由后台线程并行执行）。**处于 `XA PREPARE` 状态的事务此时不会被回滚，而是暂时保留**。
2. **Server 层 + InnoDB 协作阶段**：Server 层扫描**最新的 binlog 文件**，收集已完整写入的 XID 并确定最后有效位置，据此决定保留的 prepare 事务去留：**binlog 中存在对应 XID 的通知 InnoDB 提交，不存在的回滚**；最后把 binlog 截断到最后一个完整位置。

| 崩溃时刻 | redo log 状态 | binlog 状态 | 恢复动作 | 结果 |
| :--- | :--- | :--- | :--- | :--- |
| 写 binlog **之前** | prepare | 无该事务 | prepare 被保留至 Server 阶段，因 binlog 无对应 XID 而回滚 | 数据与 binlog 都无 → 一致 |
| 写 binlog **之后、Commit 之前** | prepare | 有完整事务（含 XID） | 按 XID 命中并提交事务 | 数据与 binlog 都有 → 一致 |
| Commit **之后** | commit | 有该事务 | 事务已提交，无需处理 | 数据与 binlog 都有 → 一致 |

> **结论**：两阶段提交保证了「**要么 binlog 和数据页都生效，要么都不生效**」。前提是 redo 与 binlog 都按 `双 1` 刷盘；若其中一个参数调整为 0 或 2，恢复窗口内可能丢日志，上述保证会打折扣。

## 8. 生产参数与实践建议

### 8.1 最小可用配置

```ini
[mysqld]
# 主库/写库：双 1，代价最大、最安全
innodb_flush_log_at_trx_commit = 1
sync_binlog = 1
binlog_format = ROW

# redo log 容量：MySQL 8.0.30+
innodb_redo_log_capacity = 4294967296      # 4GB，按写入量与恢复时间评估

# binlog 保留期（8.0 默认 30 天，按磁盘与下游同步周期调整）
binlog_expire_logs_seconds = 604800         # 7 天
```

### 8.2 常用观察 SQL

```sql
-- 1. redo log 落盘与容量概况
SHOW VARIABLES WHERE Variable_name IN (
  'innodb_flush_log_at_trx_commit', 'sync_binlog',
  'innodb_redo_log_capacity', 'innodb_log_buffer_size'
);
SHOW STATUS LIKE 'Innodb_os_log_written';
SHOW STATUS LIKE 'Innodb_log_waits';

-- 2. InnoDB 长事务与 history list length（undo 堆积信号）
SHOW ENGINE INNODB STATUS\G

-- 3. binlog 文件列表（全版本通用）与保留策略
SHOW BINARY LOGS;
SHOW VARIABLES LIKE 'binlog_expire_logs_seconds';
```

查看主库当前 binlog 写入位点需**按版本二选一**，不要跨版本混用：

```sql
-- MySQL 5.7 / 8.0（含整个 8.0 系列）使用：
SHOW MASTER STATUS;

-- MySQL 8.2+ / 8.4+ 使用：
SHOW BINARY LOG STATUS;
```

### 8.3 常见误区

1. **「调大 `innodb_log_buffer_size` 能省 commit 的 fsync」**：不能。大缓冲区只让大事务在执行期少触发几次提前刷盘，改变不了提交时的落盘要求——`commit` 仍须确保该事务全部 redo 落盘；真正减少 fsync 次数的是**组提交**合并多个事务。
2. **「`innodb_flush_log_at_trx_commit=2` 既快又不丢」**：MySQL 进程崩溃确实不丢，但机器断电仍会丢约 1 秒已提交事务；核心交易库不要选 0 或 2。
3. **「redo 文件够大就不会卡写入」**：redo 写满后必须等 checkpoint 推进，写入会被限速；容量应按写入峰值评估。
4. **「binlog 只用来做主从」**：binlog 是 PITR 的唯一来源，误删数据时「全量备份 + binlog 重放」是标准恢复路径。
5. **「undo 提交后立即释放」**：长事务会让 undo 迟迟无法 purge，监控到 history list length 持续上涨应排查未提交事务。
6. **「8.0 里用 `SHOW BINARY LOG STATUS` 替代 `SHOW MASTER STATUS`」**：`SHOW BINARY LOG STATUS` **自 MySQL 8.2.0 才引入**，8.0 分支执行会报语法错误。`SHOW MASTER STATUS` 自 **8.2.0 起废弃、8.4 移除**（8.0.22 废弃的是 `SHOW SLAVE STATUS` 等 `SLAVE` 术语，对应替代是 `SHOW REPLICA STATUS`；8.0 分支中 `SHOW MASTER STATUS` 并未废弃）。

## 9. 速查对照与自查清单

| 问题 | 结论 |
| :--- | :--- |
| redo log 与 binlog 最大的区别？ | 归属层（InnoDB vs Server）与职责（崩溃恢复 vs 复制/备份恢复）不同 |
| undo log 是物理日志还是逻辑日志？ | 逻辑日志，记录逆操作 |
| `innodb_flush_log_at_trx_commit` 默认值与影响？ | 默认 `1`，每次提交刷盘；改成 0 或 2 会扩大丢失窗口 |
| `sync_binlog` 默认值？ | MySQL 8.0 默认 `1`，每次提交 fsync binlog |
| 为什么需要两阶段提交？ | 避免 binlog 与数据页在崩溃时出现「一方有、一方无」 |
| 崩溃恢复时靠什么匹配事务？ | binlog 中的 XID 与 InnoDB prepare 状态 |
| undo 为什么提交后不立即删除？ | 还要供 MVCC 一致性读使用，依赖 Read View 关闭后才能 purge |
| 8.0.30+ redo log 目录与参数？ | `#innodb_redo` 目录，`innodb_redo_log_capacity` 控制总容量 |

自查清单：

- [ ] 核心写库已设置双 1：`innodb_flush_log_at_trx_commit=1`、`sync_binlog=1`
- [ ] `binlog_format=ROW`，确认下游工具与恢复流程能解析
- [ ] `innodb_redo_log_capacity` 已按写入峰值评估，并关注 `Innodb_log_waits`
- [ ] 监控长事务与 history list length，发现 undo 堆积及时排查
- [ ] `binlog_expire_logs_seconds` 与磁盘容量匹配，复制链路不会被过早清理
- [ ] 有定期全量备份 + binlog 归档，验证过至少一次 PITR 演练

## 10. 一句话总结

**redo log 保证已提交的事务不丢（偏移日志、引擎内），undo log 保证未提交的事务不留痕并提供旧版本读（逆操作、引擎内），binlog 保证变更可复制、可回放（Server 层、逻辑日志）；三者由内部两阶段提交串成一条线，才换来「数据页与 binlog 在任意崩溃时刻都一致」。**
