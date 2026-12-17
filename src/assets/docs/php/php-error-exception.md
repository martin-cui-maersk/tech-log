---
title: PHP 异常体系实战：Error、Exception 与全局兜底
navTitle: Error 与 Exception
category: PHP
order: 15
description: 拆解 PHP 7 的 Throwable 体系、Error 与 Exception 的边界、三种错误处理机制的配合与全局异常兜底实践
---

# PHP 异常体系实战：Error、Exception 与全局兜底

> **适用场景**：设计异常处理中间件、决定什么该 catch 什么该放行、排查「异常为什么没被捕获」。
> **一句话结论**：**PHP 7 用 `Throwable` 统一了 Error 与 Exception；业务代码只捕获 Exception，Error 通常意味着代码 bug，应由全局兜底记录后修复而不是在业务层吞掉。**

## 目录

- [1. PHP 7 的异常体系重构](#1-php-7-的异常体系重构)
- [2. Error 与 Exception 的核心区别](#2-error-与-exception-的核心区别)
- [3. 三种错误处理机制](#3-三种错误处理机制)
- [4. 全局兜底实践](#4-全局兜底实践)
- [5. 速查对照与易错点](#5-速查对照与易错点)
- [6. 一句话总结](#6-一句话总结)

---

## 1. PHP 7 的异常体系重构

PHP 7 之前，引擎级错误（类型错误、除零）通过 `E_ERROR` / `E_WARNING` 等级别触发，无法用 try-catch 捕获，致命错误直接终止脚本。

PHP 7 引入 `Throwable` 接口，把异常体系统一为两支：

```
Throwable（接口）
├── Error
│   ├── TypeError
│   ├── ParseError
│   ├── ArgumentCountError
│   ├── DivisionByZeroError
│   ├── ValueError（PHP 8.0+）
│   └── UnhandledMatchError（PHP 8.0+）
└── Exception
    ├── RuntimeException
    │   ├── OverflowException
    │   └── UnderflowException
    └── LogicException
        └── InvalidArgumentException
```

两支都实现了 `Throwable`，所以 PHP 7+ 都可以用 `catch (Throwable $e)` 一并捕获——但**能不能捕获**和**该不该捕获**是两回事。

## 2. Error 与 Exception 的核心区别

| 特性 | Error | Exception |
|---|---|---|
| 含义 | 引擎/编译级严重错误 | 业务逻辑可恢复异常 |
| 典型子类 | `TypeError`、`ParseError`、`DivisionByZeroError` | `RuntimeException`、`LogicException` |
| 是否应在业务层捕获 | 通常不——它说明代码有 bug | 是，按场景处理 |
| 公共接口 | `Throwable` | `Throwable` |

**实践原则**：

- `Exception` 是**预期内的异常路径**（参数不合法、资源不存在、网络超时），应当分类处理；
- `Error` 是**代码缺陷的信号**（类型用错、方法不存在），应记录完整堆栈并修复，而不是在业务里 catch 后继续跑——那只会把 bug 藏得更深。

```php
try {
    $service->handle($input);
} catch (ValidationException $e) {
    // 业务异常：返回 400 与字段错误信息
} catch (Throwable $e) {
    // 兜底：记录堆栈，返回 500，不暴露内部细节
    report($e);
    throw $e;
}
```

> `catch (Throwable)` 放在最后作为兜底是合理的，但不要只写它而不区分业务异常——否则所有错误都变成同一个 500，前端和调用方无法做差异化处理。

## 3. 三种错误处理机制

| 机制 | 捕获对象 | 关键限制 |
|---|---|---|
| `try-catch-finally` | `Throwable`（Error + Exception） | 只捕获 try 块内抛出的 |
| `set_error_handler()` | 传统错误级别（`E_WARNING`、`E_NOTICE`） | **不能**捕获 `E_ERROR`；返回 false 会继续走 PHP 默认处理 |
| `set_exception_handler()` | 未被 catch 的 Throwable | 全局最后一道，处理后脚本终止 |

三者不是替代关系，而是**分层互补**：

- 传统错误级别（如 `file_get_contents` 失败的 Warning）需要 `set_error_handler` 转成异常，才能纳入统一的 try-catch 体系；
- 未被捕获的异常由 `set_exception_handler` 兜底，记录日志并返回友好响应；
- `finally` 无论是否异常都执行，适合释放资源、清理临时文件。

```php
set_error_handler(function ($severity, $message, $file, $line) {
    if (!(error_reporting() & $severity)) {
        return false;   // 被配置屏蔽的错误级别，交给 PHP 默认处理
    }
    throw new ErrorException($message, 0, $severity, $file, $line);
});
```

> 转换后要根据错误级别决定是否抛出——把所有 Notice 都转异常可能让第三方库的大量警告直接中断业务。

## 4. 全局兜底实践

框架通常把异常处理集中在 HTTP Kernel 或中间件里：

```
异常抛出
  → 全局异常处理器捕获
  → 判断是否业务异常（有状态码/用户友好消息）
  → 记录日志（含 trace、request id、用户上下文）
  → 渲染响应（API 返回 JSON，页面返回错误页）
  → 500 类错误不暴露内部细节给客户端
```

四个关键点：

1. **分类**：业务异常映射 4xx，未知异常映射 500；
2. **可观测**：日志带 trace id 与请求上下文，能串联整条链路；
3. **安全**：生产环境不返回堆栈、SQL、文件路径；
4. **不吞掉**：兜底记录后若无法处理，让请求正常失败，而不是返回「看起来成功」的空数据。

```php
public function render(Throwable $e): Response
{
    if ($e instanceof HttpException) {
        return response()->json(['message' => $e->getMessage()], $e->getStatusCode());
    }

    report($e);  // 记录完整堆栈
    return response()->json(['message' => '服务器内部错误'], 500);
}
```

## 5. 速查对照与易错点

| 问题 | 结论 |
|---|---|
| `catch (Exception)` 能捕获 TypeError 吗？ | 不能，TypeError 属 Error 分支 |
| `catch (Throwable)` 能全捕获吗？ | 能，但应区分业务异常与代码缺陷 |
| `set_error_handler` 能捕获 E_ERROR 吗？ | 不能 |
| `finally` 什么时候执行？ | 无论是否异常都执行 |
| 业务异常该映射什么状态码？ | 4xx；未知异常 500 |
| 生产要返回堆栈吗？ | 不要 |

高频易错点：

1. **只 catch `Exception` 就以为万无一失**——PHP 7+ 的 TypeError、DivisionByZeroError 会绕过；
2. **把 Error 当业务异常处理**——吞掉 bug 后系统带着错误状态继续运行，问题更难定位；
3. **`set_error_handler` 返回 null**——应显式返回 false 让 PHP 继续默认处理，否则错误被静默吞掉；
4. **异常信息直接返回客户端**——泄露路径、SQL、密钥等敏感信息。

## 6. 一句话总结

**业务异常用 Exception 分类处理，引擎错误用 Error 暴露缺陷，全局 Throwable 兜底负责「记录 + 友好响应 + 不泄露」——异常处理的目标不是让所有错误消失，而是让每类错误有确定的归宿。**
