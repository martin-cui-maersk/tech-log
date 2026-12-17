---
title: 服务容器与中间件洋葱模型：Laravel 核心机制拆解
navTitle: 容器与中间件
category: Web 框架
order: 2
description: 从 bind/singleton/instance 的生命周期差异到反射自动解析，再到 array_reduce 构造的中间件闭包链
---

# 服务容器与中间件洋葱模型：Laravel 核心机制拆解

> **适用场景**：理解「依赖注入到底注入了什么」、决定某个服务该用 `bind` 还是 `singleton`、或者想知道中间件为什么能「包裹」请求。
> **一句话结论**：**容器用反射自动解析依赖、用绑定策略管理生命周期；中间件用 `array_reverse` + `array_reduce` 把管道折叠成嵌套闭包，形成执行顺序与注册顺序一致的洋葱。**

## 目录

- [1. IoC 与 DI：控制权反转在哪](#1-ioc-与-di控制权反转在哪)
- [2. 三种绑定策略的生命周期](#2-三种绑定策略的生命周期)
- [3. 反射自动解析（Autowiring）](#3-反射自动解析autowiring)
- [4. 中间件洋葱模型](#4-中间件洋葱模型)
- [5. Pipeline 源码拆解](#5-pipeline-源码拆解)
- [6. 速查对照与最佳实践](#6-速查对照与最佳实践)
- [7. 一句话总结](#7-一句话总结)

---

## 1. IoC 与 DI：控制权反转在哪

- **IoC（控制反转）**：对象的依赖不由自身 `new` 创建，而由外部容器提供——控制权从对象内部反转到容器；
- **DI（依赖注入）**：IoC 的具体实现手段，容器把依赖对象「注入」到需要它的类中；
- **容器**：维护绑定关系、解析依赖图、管理对象生命周期的核心组件。

收益不是「少写几个 new」，而是**把依赖的创建策略从使用方抽离**——同一个接口可以绑定不同实现（生产用真实服务、测试用 Mock），无需修改业务代码。

## 2. 三种绑定策略的生命周期

| 方法 | 实例创建时机 | 全局共享 | 典型场景 |
|---|---|---|---|
| `bind()` | 每次 `make()` | ✗ | 携带请求上下文的对象、有状态服务 |
| `singleton()` | 首次 `make()` 后缓存 | ✓ | 数据库连接、缓存驱动、配置对象 |
| `instance()` | 从不（绑定已有对象） | ✓ | 测试 Mock 注入、预构建对象 |
| `make()` | — | — | 消费端解析 API |

**选型判断只有一条**：这个服务能否安全地被所有调用方共享？

- 若它持有**请求级数据**（当前登录用户、本次 Request），用 `singleton` 会造成跨请求数据泄漏——必须用 `bind`；
- 若它持有连接池或配置这类**无状态/可共享**资源，用 `singleton` 避免重复建连；
- 测试时直接 `instance()` 注入 Mock，是最干净的隔离方式。

> 常驻内存框架（Hyperf 等）中这条规则更严格：单例会跨请求存活，任何请求级状态放进单例都会污染后续请求。

## 3. 反射自动解析（Autowiring）

`container->make('UserService')` 的解析流程：

```
是否有显式绑定？
├─ 有 → 执行绑定的工厂闭包
└─ 无 → ReflectionClass 分析构造函数
          → 有参数？递归 make 每个参数类型
          → 参数有默认值？用默认值
          → 所有依赖就绪 → 实例化
```

核心工具是 `ReflectionClass`：容器读取构造函数的参数类型声明，递归解析每一层依赖，直到全部可实例化。

```php
class UserService
{
    public function __construct(
        private UserRepository $repo,      // 容器递归解析
        private LoggerInterface $logger,   // 接口 → 由绑定决定具体实现
    ) {}
}
```

**约束与边界**：

- 接口必须有显式绑定，否则容器不知道该实例化哪个实现；
- 标量参数（string/int）无法自动解析，必须提供默认值或显式绑定；
- 循环依赖（A 依赖 B、B 依赖 A）会导致无限递归，容器通常抛异常；
- 反射有性能成本，生产环境应缓存容器解析结果或用 Laravel 的 `build` 缓存。

## 4. 中间件洋葱模型

```
请求 → A 前置 → B 前置 → 控制器 → B 后置 → A 后置 → 响应
```

每个中间件调用 `$next($request)` 传递控制权，`$next` 返回后做后置处理（如记录耗时、加响应头）。**不调用 `$next` 就短路**——认证失败直接返回 401，后续中间件与控制器都不执行。

```php
class LogMiddleware
{
    public function handle($request, Closure $next)
    {
        $start = microtime(true);
        $response = $next($request);             // 前置 → 深入 → 后置
        $response->header('X-Elapsed', (microtime(true) - $start) * 1000);
        return $response;
    }
}
```

> **前置逻辑按注册顺序执行，后置逻辑按注册顺序的逆序执行**——这是洋葱模型最关键的执行特征，也是排查「响应头为什么被后来的中间件覆盖」的入口。

## 5. Pipeline 源码拆解

`Illuminate\Pipeline\Pipeline::then()` 的等价实现：

```php
public function then (Closure $destination): mixed
{
    $pipeline = array_reduce(
        array_reverse($this->pipes),      // ① 倒序
        $this->carry(),                   // ② 包裹函数
        $this->prepareDestination($destination)  // ③ 初始值：最内层控制器
    );

    return $pipeline($this->passable);    // ④ 触发整条链
}
```

三个要素：

| 要素 | 含义 | 示例 |
|---|---|---|
| `$passable` | 被传递的载体 | `Request` 实例 |
| `$pipes` | 中间件数组 | `[AuthMiddleware::class, LogMiddleware::class]` |
| `$destination` | 最终处理闭包 | 调用控制器 |

**为什么先 `array_reverse`**：`array_reduce` 从左到右折叠，每次把当前元素包在上次结果的外层。倒序后，第一个注册的中间件成为最外层，其 before 逻辑最先执行——执行顺序与注册顺序一致。

**`carry()` 的作用**：返回一个两参数闭包作为 reduce 的 callable，接收 `$stack`（内层闭包）与 `$pipe`（当前中间件），产出「调用该中间件并把 `$stack` 作为 `$next` 传入」的新闭包。

一个最小可运行版本：

```php
$pipeline = array_reduce(
    array_reverse($middlewares),
    fn ($next, $middleware) => fn ($request) => $middleware->handle($request, $next),
    fn ($request) => $controller($request)
);

$response = $pipeline($request);
```

## 6. 速查对照与最佳实践

| 问题 | 结论 |
|---|---|
| 请求级数据服务用哪种绑定？ | `bind()`——`singleton` 会跨请求泄漏 |
| 数据库连接用什么？ | `singleton()`——避免重复建连 |
| 测试如何替换实现？ | `instance()` 注入 Mock |
| 接口没有绑定会怎样？ | 容器无法解析，抛异常 |
| 中间件为什么不调用 `$next` 会短路？ | 控制权不再向内传递，直接返回响应 |
| Pipeline 为什么 `array_reverse`？ | 让注册顺序 = 执行顺序 |
| 后置逻辑执行顺序？ | 与注册顺序相反 |

最佳实践清单：

- [ ] 依赖抽象（接口）而非具体实现，绑定集中在 ServiceProvider；
- [ ] 请求级状态绝不进 singleton，尤其在常驻内存框架中；
- [ ] 中间件只做横切关注点（认证、日志、限流），不写业务逻辑；
- [ ] 需要短路的中间件（认证）放在管道前部；
- [ ] 中间件耗时统计放在 `$next()` 之后，记录完整链路时间。

## 7. 一句话总结

**容器解决「对象从哪来、活多久」，中间件解决「请求经过哪些横切层」——前者靠反射与绑定策略，后者靠倒序折叠闭包；两者的共同目标都是把变化点从业务代码里挪出去。**
