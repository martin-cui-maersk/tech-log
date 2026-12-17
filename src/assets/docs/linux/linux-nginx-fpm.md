---
title: Nginx 与 PHP-FPM 实战：进程模型、FastCGI 通信与常见故障
navTitle: Nginx 与 PHP-FPM
category: Linux
order: 3
description: 拆解 Nginx master/worker 架构与 epoll 事件模型、FastCGI 协议与 Socket 选型，并给出 502/504 的排查路径
---

# Nginx 与 PHP-FPM 实战：进程模型、FastCGI 通信与常见故障

> **适用场景**：配置 PHP 服务、排查 502/504、判断 Unix Socket 与 TCP 该怎么选时。
> **一句话结论**：**Nginx 用 master/worker + epoll 扛并发连接，PHP-FPM 用 master/worker 管理常驻进程；两者通过 FastCGI 协议通信，Socket 选型是「本机性能」与「跨机能力/稳定性」的权衡。**

## 目录

- [1. Nginx 的进程与事件模型](#1-nginx-的进程与事件模型)
- [2. PHP-FPM 的进程模型](#2-php-fpm-的进程模型)
- [3. FastCGI 通信链路](#3-fastcgi-通信链路)
- [4. Unix Socket 与 TCP 的选型](#4-unix-socket-与-tcp-的选型)
- [5. 502 / 504 排查路径](#5-502-504-排查路径)
- [6. 速查对照与配置清单](#6-速查对照与配置清单)
- [7. 一句话总结](#7-一句话总结)

---

## 1. Nginx 的进程与事件模型

### master / worker 架构

```
master 进程（root）
  ├── worker 进程 × N（普通用户）— 处理网络请求
  ├── worker 进程
  └── ...
```

| 角色 | 职责 |
|---|---|
| **master** | 读取配置、管理 worker（启动/停止/平滑重载）、绑定端口、处理信号 |
| **worker** | 实际处理请求，彼此独立，共享监听 socket |

**为什么这样设计**：

1. **平滑重载**：`nginx -s reload` 时 master 启动新 worker 用新配置，旧 worker 处理完现有请求后退出——不中断服务；
2. **故障隔离**：单个 worker 崩溃不影响其他 worker；
3. **多核利用**：worker 数设为 CPU 核数，每个 worker 单线程跑事件循环，避免多线程上下文切换。

### 事件驱动模型

每个 worker 用 `epoll` 监听多个连接，单线程处理所有就绪事件：

```
accept 连接 → epoll 注册 → 事件就绪 → 非阻塞读写 → 处理 → 保持/关闭连接
```

一个 worker 可同时维持数万连接，因为**连接生命周期中大部分时间在等待，并不占用 CPU**。这就是 Nginx 内存占用低、并发高的根本原因。

> worker_connections × worker_processes = 最大并发连接数。调整前先确认系统的文件描述符上限（`ulimit -n`）。

## 2. PHP-FPM 的进程模型

PHP-FPM 是 FastCGI 进程管理器，同样是 master/worker 结构：

| 角色 | 职责 |
|---|---|
| **master** | 管理 worker 池、监听配置变化、平滑重启 |
| **worker** | 常驻内存，每次处理一个 FastCGI 请求，处理完回到空闲池等待下一个 |

**与 PHP-FPM 之前模式的差异**：早期 `mod_php` 把解释器嵌进 Web 服务器进程，每个 Apache 进程都持有一份 PHP；PHP-FPM 把 PHP 独立成进程池，Nginx 只负责静态资源与反向代理，职责分离。

### 三种进程管理模式（pm）

| 模式 | 行为 | 适用 |
|---|---|---|
| `static` | 固定 `pm.max_children` 个 worker | 负载稳定、内存可预测 |
| `dynamic` | 按 `start_servers` / `min_spare` / `max_spare` 动态伸缩 | 负载波动 |
| `ondemand` | 有请求时才 fork，空闲后回收 | 低流量、内存紧张 |

**`pm.max_children` 的关键计算**：设得太小，请求排队、响应变慢；设得太大，内存耗尽。估算方式：

```
max_children ≈ 可用内存 / 单个 PHP 进程平均内存
```

务必通过压测确认单进程内存峰值，并预留系统与其他服务所需内存。

## 3. FastCGI 通信链路

```
客户端
  → Nginx（解析请求、匹配 location）
  → fastcgi_pass 指定的后端（Socket / TCP）
  → PHP-FPM master 分配给空闲 worker
  → worker 设置 CGI 环境变量、执行 PHP 脚本
  → 响应经 FastCGI 协议返回 Nginx
  → Nginx 返回客户端
```

Nginx 的关键配置：

```nginx
location ~ \.php$ {
    fastcgi_pass   unix:/run/php/php8.4-fpm.sock;
    fastcgi_index  index.php;
    fastcgi_param  SCRIPT_FILENAME $document_root$fastcgi_script_name;
    include        fastcgi_params;
}
```

> `SCRIPT_FILENAME` 拼错是「404 或空白页」的高频原因——PHP-FPM 找不到要执行的脚本文件。

FastCGI 的本质是**带长度前缀的二进制协议**，比传统 CGI 每次 fork 进程的开销低得多——FPM worker 常驻，请求来了直接处理。

## 4. Unix Socket 与 TCP 的选型

| 维度 | Unix Socket | TCP（127.0.0.1:9000） |
|---|---|---|
| 通信路径 | 内核本地 IPC，无网络协议栈开销 | 经 TCP/IP 协议栈 |
| 性能 | 略高（本机场景） | 略低 |
| 跨机 | ✗ 只能本机 | ✓ 可跨主机 |
| 权限 | 需 Nginx 用户有 socket 文件权限 | 靠端口与防火墙控制 |
| 高并发稳定性 | 极端并发下可能出现 connect 失败 | 更稳，内核 backlog 机制成熟 |
| 容器化 | 需共享 volume | 天然支持服务发现 |

**选型建议**：

- 本机部署、追求极限性能 → Unix Socket，注意 `listen.owner/group` 权限；
- 跨机部署、容器编排、需要监控连接 → TCP；
- 高并发不确定时，TCP 的稳定性通常比那点性能差异更重要——先用 TCP 压测，确有瓶颈再换 Socket 对比数据。

## 5. 502 / 504 排查路径

### 502 Bad Gateway

含义：Nginx 从上游（PHP-FPM）收到了无效响应或根本连不上。

```
① 看 PHP-FPM 是否存活：systemctl status php-fpm
② 看 FPM 错误日志：www.log / slow.log
③ 检查 fastcgi_pass 地址是否正确（socket 路径 / 端口）
④ 检查 socket 文件权限与属主
⑤ 看是否 max_children 打满导致连接被拒
⑥ 看 nginx error.log：connect() failed (111) / (13: Permission denied)
```

### 504 Gateway Timeout

含义：Nginx 等 PHP-FPM 响应超时。

```
① 看 request_terminate_timeout（FPM）与 fastcgi_read_timeout（Nginx）
② 看 slow.log 找出慢脚本
③ 看数据库/外部 API 是否拖慢
④ 看 max_children 是否不足导致排队
⑤ 看 PHP 的 max_execution_time
```

| 错误 | 常见根因 | 首选动作 |
|---|---|---|
| 502 | FPM 挂了 / socket 权限 / 地址错 | 看 FPM 状态与 nginx error.log |
| 504 | 脚本超时 / 排队 | 看 slow.log 与超时配置 |
| 间歇 502 | max_children 打满 | 调大进程池或优化慢请求 |
| 空白页 | SCRIPT_FILENAME 错误 | 检查 fastcgi_param |

## 6. 速查对照与配置清单

| 问题 | 结论 |
|---|---|
| Nginx 为什么用多 worker？ | 平滑重载 + 故障隔离 + 多核利用 |
| 一个 worker 能撑多少连接？ | worker_connections × worker 数，受 fd 上限约束 |
| PHP-FPM 为什么常驻？ | 避免每个请求 fork 进程 |
| max_children 怎么定？ | 可用内存 / 单进程峰值内存 |
| Socket 还是 TCP？ | 本机极致性能选 Socket；跨机/容器/稳定性选 TCP |
| 502 先看什么？ | FPM 是否存活、nginx error.log |

配置清单：

- [ ] worker_processes 设为 CPU 核数，worker_connections 配合 fd 上限；
- [ ] FPM `pm.max_children` 基于压测与内存计算，不拍脑袋；
- [ ] 开启 FPM slow log，阈值与业务 SLA 对齐；
- [ ] Nginx 与 FPM 超时配置协调，不要一边 60s 一边 30s；
- [ ] 502/504 有监控告警，日志集中收集。

## 7. 一句话总结

**Nginx 负责「用 epoll 高效接连接」，PHP-FPM 负责「用常驻进程池跑 PHP」，两者通过 FastCGI 协作；性能调优的核心是让连接数、进程数与内存匹配，而 502/504 的排查永远是先看日志再改配置。**
