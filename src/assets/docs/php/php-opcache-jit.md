---
title: PHP 性能底层：OPcache 与 JIT 工作机制
navTitle: OPcache 与 JIT
category: PHP
order: 13
description: 从 PHP 的编译链路讲到 OPcache 共享内存缓存、缓存失效配置，再到 JIT 的 tracing/function 模式与适用边界
---

# PHP 性能底层：OPcache 与 JIT 工作机制

> **适用场景**：配置生产环境 PHP、判断「开了 JIT 为什么没变快」、理解 PHP 代码的执行开销到底花在哪。
> **一句话结论**：**OPcache 把编译产物 Opcodes 放进共享内存，省掉每次请求的编译开销；JIT 再把热点 Opcodes 编译成机器码，但只对 CPU 密集型场景有显著收益，I/O 型 Web 请求提升有限。**

## 目录

- [1. PHP 的编译执行链路](#1-php-的编译执行链路)
- [2. OPcache 的介入点与共享内存](#2-opcache-的介入点与共享内存)
- [3. 缓存失效：开发与生产的配置差异](#3-缓存失效开发与生产的配置差异)
- [4. JIT：从 Opcodes 到机器码](#4-jit从-opcodes-到机器码)
- [5. tracing 与 function 两种模式](#5-tracing-与-function-两种模式)
- [6. 速查对照与生产配置清单](#6-速查对照与生产配置清单)
- [7. 一句话总结](#7-一句话总结)

---

## 1. PHP 的编译执行链路

PHP 执行每个脚本前都要走完整编译链路：

```
.php 源码
  → 词法分析（Tokenization）→ Token 流
  → 语法分析（Parsing）     → AST
  → 编译（Compilation）     → Opcodes
  → Zend VM 解释执行
```

编译是**纯 CPU 密集型**操作。对生产环境里不会变化的代码（框架、业务文件），每次请求重新编译是完全没有意义的浪费——这正是 OPcache 要解决的问题。

## 2. OPcache 的介入点与共享内存

OPcache 在「生成 Opcodes 之后、Zend VM 执行之前」拦截，把 Opcodes 序列化存入**共享内存**：

- **命中**：直接从共享内存取 Opcodes 交给 Zend VM，跳过整条编译链路；
- **未命中**：重新编译并写入共享内存。

### 与 PHP-FPM 进程模型的关系

PHP-FPM 有一个 master 与多个 worker。OPcache 把共享内存映射到所有 worker 的地址空间：

- 同一份 Opcodes 只编译一次（通常由第一个处理该文件的 worker 完成）；
- 其余 worker **共享读取同一块物理内存**，各自不维护副本；
- 100 个 worker 的 OPcache 内存消耗与 1 个 worker 相近。

> 这意味着 OPcache 的内存配置是**全局共享池**，不是按 worker 数线性增长——但缓存的文件数过多时仍会撑满 `opcache.memory_consumption`，导致频繁的缓存淘汰。

## 3. 缓存失效：开发与生产的配置差异

`opcache.validate_timestamps` 控制是否主动检查文件变更：

| 配置 | 行为 | 场景 |
|---|---|---|
| `validate_timestamps=1` + `revalidate_freq=2`（默认） | 每 2 秒检查文件 mtime，变化则重编译 | **开发环境** |
| `validate_timestamps=0` | 完全不检查，代码更新后必须手动重置 | **生产环境（推荐）** |

生产环境关闭时间戳检查可以省掉每次请求的文件 stat 开销，但**部署后必须显式清理 OPcache**，否则新代码不会生效：

```bash
# 方式一：重启 PHP-FPM（最简单，但有连接抖动）
systemctl reload php-fpm

# 方式二：调用 opcache_reset()（需通过受控端点触发）
php -r "var_dump(opcache_reset());"
```

> 灰度发布或 Kubernetes 滚动更新时，旧 pod 的 OPcache 不会随代码卷更新而改变——必须在启动流程里显式 reset，否则「代码已更新但行为还是旧的」。

## 4. JIT：从 Opcodes 到机器码

JIT（PHP 8.0+）是 OPcache 的一部分：把频繁执行的 Opcodes 动态编译为 CPU 可直接执行的**原生机器码**，绕过 Zend VM 的解释开销。它依赖 OPcache 开启，并用 DynASM 生成机器码。

**JIT 默认关闭**，真正的开关是 buffer 大小：

```ini
opcache.enable=1
opcache.jit_buffer_size=128M   ; 非 0 才真正启用
opcache.jit=tracing            ; 模式
```

### 为什么 JIT 对普通 Web 请求提升有限

典型 PHP Web 请求的时间构成里，**I/O（数据库、Redis、HTTP 调用）占绝大部分**，Zend VM 解释 Opcodes 的 CPU 开销占比很小。JIT 优化的是后者，所以：

| 场景 | JIT 收益 |
|---|---|
| CPU 密集型（大量数值计算、图像处理、加密） | 显著 |
| I/O 密集型（常规 CRUD、调用外部 API） | 很小，甚至因编译开销略降 |
| 长驻进程反复执行同一热点函数 | 明显 |

> 结论：不要因为「PHP 8 有 JIT」就默认开启。先看 CPU 火焰图，确认瓶颈在 PHP 执行 rather than I/O，再谈 JIT。

## 5. tracing 与 function 两种模式

| 模式 | 编译粒度 | 触发策略 | 特点 |
|---|---|---|---|
| **tracing**（默认） | 热点执行路径 | 运行时识别高频路径，按 trace 编译 | 覆盖跨函数热路径，编译更智能 |
| **function** | 单个函数 | 函数被调用达到阈值后整体编译 | 粒度粗、触发简单，适合函数调用集中的场景 |

`opcache.jit` 也接受 4 位数字（CRTO）做精细控制，分别指定触发策略、寄存器分配、优化级别与特定优化开关。生产环境建议先用别名，确有性能分析依据再调数字。

## 6. 速查对照与生产配置清单

| 问题 | 结论 |
|---|---|
| OPcache 缓存的是什么？ | 编译产物 Opcodes，存共享内存 |
| 能省掉什么开销？ | 词法/语法分析和编译，不省 I/O |
| 生产要不要检查文件时间戳？ | 关闭，部署后显式 reset |
| 100 个 worker 内存会翻 100 倍吗？ | 不会，共享内存 |
| JIT 开了一定更快吗？ | 不一定，I/O 型场景收益很小 |
| tracing 与 function 怎么选？ | 默认 tracing；函数调用集中可试 function |

生产配置清单：

- [ ] `opcache.enable=1`，`memory_consumption` 按缓存文件数评估；
- [ ] 生产设 `validate_timestamps=0`，部署流程里显式 `opcache_reset()`；
- [ ] 用 `opcache_get_status()` 监控命中率与内存使用；
- [ ] JIT 仅在 CPU 密集型场景开启，并配置足够 `jit_buffer_size`；
- [ ] 开启后用火焰图对比前后数据，不凭感觉判断收益。

## 7. 一句话总结

**OPcache 省的是「重复编译」的 CPU，JIT 省的是「解释 Opcodes」的 CPU——两者都只优化 PHP 自身的执行开销；当瓶颈在数据库和网络时，先优化 I/O，再谈 OPcache 与 JIT。**
