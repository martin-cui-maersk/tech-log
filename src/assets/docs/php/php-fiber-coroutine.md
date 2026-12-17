---
title: PHP Fiber 与协程实战：有栈挂起、事件循环与 Swoole 边界
navTitle: Fiber 与协程
category: PHP
order: 16
description: 拆解 Generator 无栈状态机与 Fiber 有栈协程的本质差异、事件循环协作方式，以及 Fiber 与 Swoole Hook 的能力边界
---

# PHP Fiber 与协程实战：有栈挂起、事件循环与 Swoole 边界

> **适用场景**：理解 PHP 8.1 的 Fiber 到底解决了什么问题、为什么 Fiber 本身不加速 I/O、以及在 Fiber 与 Swoole 之间如何选型。
> **一句话结论**：**Generator 是无栈状态机，挂起能力不穿透调用栈；Fiber 有独立执行栈，可在任意深度挂起；但 Fiber 只管「切换」不管 I/O，要非阻塞必须配事件循环和异步 I/O 原语。**

## 目录

- [1. Generator：无栈协程的状态机](#1-generator无栈协程的状态机)
- [2. Fiber：有栈协程的挂起能力](#2-fiber有栈协程的挂起能力)
- [3. Fiber 的状态机与 API](#3-fiber-的状态机与-api)
- [4. Fiber + 事件循环才非阻塞](#4-fiber-事件循环才非阻塞)
- [5. Fiber 与 Swoole 的能力边界](#5-fiber-与-swoole-的能力边界)
- [6. 速查对照与选型清单](#6-速查对照与选型清单)
- [7. 一句话总结](#7-一句话总结)

---

## 1. Generator：无栈协程的状态机

PHP 编译器把含 `yield` 的函数编译成实现 `Iterator` 的状态机对象（`Generator` 实例）。每次 `yield` 保存：

- 当前函数的局部变量快照；
- 下次恢复的 opcode 偏移量（执行位置）。

**关键限制**：`yield` 只能出现在 Generator 函数本身中，**无法在其调用的普通函数里使用**——挂起能力不穿透调用栈。`yield from` 可以委托给另一个 Generator，但每层嵌套都必须显式写 `yield from`。

```php
function gen() {
    yield 1;
    helper();   // helper() 里不能直接 yield
}
```

## 2. Fiber：有栈协程的挂起能力

PHP 8.1 引入的 Fiber 持有**独立的 C 级执行栈**。`Fiber::suspend()` 可以在 Fiber 内部**任意深度**的调用栈中调用：挂起时引擎保存整个调用栈（寄存器状态、栈帧链），恢复时从被挂起处继续。

```php
$fiber = new Fiber(function (): void {
    $value = Fiber::suspend('paused');   // 深层函数中也能挂起
    echo "resumed: $value\n";
});

$out = $fiber->start();      // 'paused'
$fiber->resume('hello');     // resumed: hello
```

| 维度 | Generator（无栈） | Fiber（有栈） |
|---|---|---|
| 挂起位置 | 仅 Generator 函数内 | 任意调用深度 |
| 状态保存 | 局部变量 + opcode 位置 | 完整调用栈 |
| 恢复方式 | `Generator::send()` | `Fiber::resume()` |
| 典型用途 | 惰性序列、生成器表达式 | 协程调度、异步框架 |

## 3. Fiber 的状态机与 API

```
created --start()--> running --Fiber::suspend()--> suspended
running --callable 返回--> terminated
suspended --resume()--> running
```

| API | 作用 |
|---|---|
| `new Fiber(callable)` | 创建，不执行 |
| `$fiber->start(...$args)` | 首次启动，执行到第一次挂起或结束 |
| `Fiber::suspend($value)` | 在当前 Fiber 内挂起，把值返回给 resume 调用方 |
| `$fiber->resume($value)` | 恢复执行，把值传回 suspend 处 |
| `$fiber->getReturn()` | 获取终止时的返回值 |
| `$fiber->isTerminated()` / `isSuspended()` | 状态查询 |

值在 `suspend()` 与 `resume()` 之间**双向传递**——这是 Fiber 作为协程原语的核心能力，也是实现 async/await 风格 API 的基础。

## 4. Fiber + 事件循环才非阻塞

**Fiber 本身不了解也不干预任何 I/O。** 在 Fiber 内调用 `file_get_contents()`、`PDO::query()`、`sleep()` 等原生函数，依然是同步阻塞——阻塞整个线程，**不会触发任何协程调度**。

要实现非阻塞，需要三件事：

1. 一个事件循环（Revolt / ReactPHP / AMPHP）；
2. 使用事件循环提供的**异步 I/O 原语**，而不是 PHP 原生阻塞函数；
3. 等待 I/O 时调用 `Fiber::suspend()` 交还控制权，就绪后事件循环调 `$fiber->resume()`。

```
请求 A → 发起非阻塞连接 → suspend → 事件循环调度请求 B
请求 B → 发起异步 DB 查询 → suspend → 事件循环等待
内核通知 socket 就绪 → resume A
内核通知 DB 结果就绪 → resume B
```

**代价**：所有 I/O 都必须换成异步版本，生态适配工作量不小。这也是为什么直接使用 Fiber 写业务的情况较少，通常由框架封装。

## 5. Fiber 与 Swoole 的能力边界

| 维度 | Fiber | Swoole 协程 |
|---|---|---|
| 层级 | 语言级原语 | C 扩展 + 运行时 Hook |
| I/O 处理 | 不干预，需配事件循环与异步 API | `enableCoroutine()` 运行时替换阻塞函数为协程版 |
| 代码改造 | 所有 I/O 换异步 API | **同步代码可透明协程化** |
| 依赖 | PHP 8.1+ 内置 | 需安装 Swoole 扩展 |
| 适用 | 框架作者、异步库开发 | 业务侧高并发改造 |

Swoole 的两层机制：协程调度器（事件循环 + 有栈协程）+ I/O Hook（运行时把 `PDO`、`sleep`、socket 等内置函数替换为非阻塞实现）。这让大量同步写法**无需改写**就获得协程能力——代价是调试复杂度、扩展依赖和内存常驻带来的状态污染风险。

> 选型：自己写异步库或需要标准 PHP 生态可移植性 → Fiber + Revolt；现有同步业务要快速协程化、能接受扩展依赖 → Swoole。

## 6. 速查对照与选型清单

| 问题 | 结论 |
|---|---|
| Generator 能在普通函数里 yield 吗？ | 不能，无栈 |
| Fiber 能在深层函数挂起吗？ | 能，有独立栈 |
| Fiber 自动让 I/O 非阻塞吗？ | 不会，需配事件循环与异步 API |
| Swoole 为什么能透明改造？ | 运行时 Hook 替换阻塞函数 |
| Fiber 与 Swoole 是竞争关系吗？ | 层级不同：原语 vs 完整运行时 |
| 常驻内存协程要注意什么？ | 全局状态污染与内存泄漏 |

清单：

- [ ] 不要把 Fiber 当作「自动加速」开关，先确认 I/O 是否异步；
- [ ] 用 Fiber 时所有 I/O 换用事件循环提供的原语；
- [ ] 常驻协程服务里避免请求级数据进全局单例；
- [ ] 协程化后重新评估连接池大小与超时设置。

## 7. 一句话总结

**Generator 的挂起不穿透调用栈，Fiber 的挂起可以；但两者都只解决「执行单元切换」，不解决「I/O 阻塞」——Swoole 的差异化价值在于用 Hook 把阻塞 I/O 透明替换掉，而 Fiber 的价值在于给 PHP 生态提供了标准化的协程原语。**
