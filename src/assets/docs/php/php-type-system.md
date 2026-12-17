---
title: PHP 类型系统实战：strict_types、联合类型与 never
navTitle: PHP 类型系统
category: PHP
order: 17
description: 拆解 strict_types 的文件级作用域、int→float 豁免、union/intersection 类型约束与 never 返回类型的语义
---

# PHP 类型系统实战：strict_types、联合类型与 never

> **适用场景**：给老项目加类型声明、排查「明明声明了 int 却传进了字符串」、决定要不要开严格模式。
> **一句话结论**：**`strict_types=1` 只约束「当前文件发出的调用」，不是全局开关；联合类型用 `|` 表示「或」，交集类型用 `&` 表示「且」；`never` 表示函数永不正常返回。**

## 目录

- [1. 两种类型模式](#1-两种类型模式)
- [2. strict_types 只管调用方](#2-strict_types-只管调用方)
- [3. int → float 的豁免规则](#3-int-float-的豁免规则)
- [4. 联合类型与交集类型](#4-联合类型与交集类型)
- [5. never 返回类型](#5-never-返回类型)
- [6. 速查对照与落地清单](#6-速查对照与落地清单)
- [7. 一句话总结](#7-一句话总结)

---

## 1. 两种类型模式

| 特性 | 强制模式（默认） | 严格模式（`strict_types=1`） |
|---|---|---|
| 传参行为 | 允许隐式强转（`"3"` → `3`） | 类型不匹配直接抛 `TypeError` |
| 激活方式 | 默认 | 文件第一行声明 |
| 作用范围 | — | **只影响当前文件发出的调用** |

强制模式下 `"123"` 可以传给 `int` 参数、`true` 可以传给 `string` 参数——这种隐式转换在业务代码里经常掩盖数据问题（比如接口传了字符串 ID 却没被发现）。

## 2. strict_types 只管调用方

这是最容易误解的点：`strict_types` 是**文件级**开关，约束的是「从当前文件发出的函数调用」，与被调函数定义在哪个文件无关。

```php
// b.php（定义方，未声明严格模式）
function add(int $a, int $b): int { return $a + $b; }

// a.php（调用方，声明严格模式）
declare(strict_types=1);
require 'b.php';

add("3", "4");  // TypeError：调用方是严格模式
```

若 `a.php` 去掉声明，`add("3", "4")` 会被强转为 `add(3, 4)` 正常执行。**结论：要真正启用严格模式，必须给所有业务文件都加上声明，而不只是定义函数的文件。**

两个使用约束：

- `declare(strict_types=1)` 必须是文件内第一条可执行语句（`<?php` 之后，任何代码之前），否则 Fatal Error；注释和 BOM 可以在前面；
- 它不作用于内部函数调用之外的场景（如 `call_user_func` 的回调参数仍按回调定义方文件判断）。

## 3. int → float 的豁免规则

严格模式下有一条例外：**`int` 传给 `float` 参数合法**，因为这是类型扩展而非强转：

```php
declare(strict_types=1);

function scale(float $n): float { return $n * 1.5; }

scale(4);     // ✅ int 扩展为 float 4.0
scale("4");   // ❌ TypeError：string 不享有豁免
```

反向（float → int）不豁免，会抛 TypeError——这是合理的，因为会丢失精度。

## 4. 联合类型与交集类型

**联合类型（PHP 8.0）** 用 `|` 表示「多个类型之一」：

```php
function find(int|string $id): User|null
{
    return $this->repo->find($id);
}
```

**交集类型（PHP 8.1）** 用 `&` 表示「同时满足多个类型」，主要用于接口组合：

```php
function render(Renderable&JsonSerializable $item): string
{
    return json_encode($item->render());
}
```

约束与注意：

| 规则 | 说明 |
|---|---|
| `null` 写法 | `int|string|null`，或 PHP 8.2+ 用 `?int` 简写可空单类型 |
| `false` 特例 | 可参与联合（`int|false`），旧写法 `?int` 不能表达 |
| `void` 限制 | 不能与其他类型组成联合 |
| `DNF` 类型（8.2） | `(A&B)|C` 形式的析取范式，用于复杂约束 |
| 交集重叠 | `A&B` 若两类型无公共实现，实际参数不可能满足 |

## 5. never 返回类型

`never`（PHP 8.1+）表示函数**永不正常返回**——要么抛异常，要么调用 `exit` / `die`：

```php
function fail(string $message): never
{
    throw new RuntimeException($message);
}

function redirect(string $url): never
{
    header('Location: ' . $url);
    exit;
}
```

与 `void` 的区别：

| 类型 | 含义 | 能否有 return |
|---|---|---|
| `void` | 正常返回，但没有值 | `return;` 可以，`return 1;` 不行 |
| `never` | 根本不返回（抛异常或终止） | 任何 `return` 都不允许 |

`never` 对静态分析很有价值：调用 `fail()` 之后的代码被判定为不可达，能避免「异常抛出后还继续使用未初始化变量」这类误报。

## 6. 速查对照与落地清单

| 问题 | 结论 |
|---|---|
| strict_types 是全局开关吗？ | 否，只管当前文件的调用 |
| 只在定义文件写有效吗？ | 无效，调用方文件也要写 |
| 严格模式下 int 传 float 合法吗？ | 合法（类型扩展） |
| `int|string` 是什么意思？ | 联合类型：二者之一 |
| `A&B` 是什么意思？ | 交集类型：同时满足 |
| never 与 void 区别？ | never 永不正常返回 |
| 声明必须放哪？ | 文件第一条可执行语句 |

落地清单：

- [ ] 新项目统一在业务文件首行加 `declare(strict_types=1)`；
- [ ] 老项目逐文件启用，配合静态分析工具检查隐式转换；
- [ ] 接口入参用联合类型明确可接受范围，避免 mixed；
- [ ] 抛出/终止的辅助函数标注 `never`，帮助静态分析。

## 7. 一句话总结

**PHP 类型系统的关键在于「严格模式按调用方文件生效」——想真正严格必须全项目声明；联合与交集类型把参数的合法范围写进签名，never 把「不会返回」的语义交给静态分析——类型声明的价值是让错误在编译/静态分析阶段暴露，而不是运行到一半才炸。**
