---
title: Composer 自动加载与 PSR-4 实战
navTitle: Composer 自动加载
category: PHP
order: 14
description: 拆解 spl_autoload_register 机制、PSR-4 映射规则、四种加载策略与 dump-autoload 优化选项
---

# Composer 自动加载与 PSR-4 实战

> **适用场景**：配置项目命名空间、排查「Class not found」、理解为什么改了目录结构后需要重新 dump-autoload。
> **一句话结论**：**Composer 只是往 `spl_autoload_register` 注册了一个回调，按 PSR-4 规则把「类名」翻译成「文件路径」；所谓自动加载，本质是延迟到用到时才 require。**

## 目录

- [1. 从手动 require 到自动加载](#1-从手动-require-到自动加载)
- [2. 四种加载策略](#2-四种加载策略)
- [3. PSR-4 映射规则](#3-psr-4-映射规则)
- [4. dump-autoload 的优化选项](#4-dump-autoload-的优化选项)
- [5. 常见 Class not found 排查](#5-常见-class-not-found-排查)
- [6. 速查对照与清单](#6-速查对照与清单)
- [7. 一句话总结](#7-一句话总结)

---

## 1. 从手动 require 到自动加载

早期 PHP 项目要手动 `require` 每个文件，类一多就变成维护噩梦。PHP 5.1 引入 `spl_autoload_register()`，允许注册多个回调：当代码使用尚未定义的类时，PHP 依次调用这些回调去加载对应文件。

Composer 在 `vendor/autoload.php` 中注册自己的加载器。开发者只需在入口 `require 'vendor/autoload.php'` 一次，之后所有符合规则的类自动加载。

```php
// 典型自动加载触发链
new App\Service\UserService();
  → PHP 发现类未定义
  → 调用 Composer 注册的 autoloader
  → 按 PSR-4 映射到 src/Service/UserService.php
  → require 该文件
  → 类定义出现，实例化继续
```

## 2. 四种加载策略

| 策略 | 配置 | 原理 | 场景 |
|---|---|---|---|
| **PSR-4** | `"autoload": {"psr-4": {...}}` | 命名空间前缀 → 目录前缀，一一映射 | 现代项目首选 |
| **PSR-0** | `"autoload": {"psr-0": {...}}` | 包含完整命名空间路径 | 旧项目兼容，已弃用 |
| **classmap** | `"autoload": {"classmap": [...]}` | 扫描目录生成「类名→文件」映射表 | 无命名空间的遗留代码 |
| **files** | `"autoload": {"files": [...]}` | 每次请求都 require 指定文件 | 全局辅助函数文件 |

> `files` 是唯一「无条件加载」的策略——它不依赖类被使用，每个请求都会执行。只放必须全局存在的函数文件，别滥用。

## 3. PSR-4 映射规则

```json
{
    "autoload": {
        "psr-4": {
            "App\\": "src/"
        }
    }
}
```

使用 `new App\Service\UserService()` 时的查找过程：

1. 匹配命名空间前缀 `App\` → 基目录 `src/`；
2. 去掉前缀，剩 `Service\UserService`；
3. 把 `\` 替换为目录分隔符 → `Service/UserService`；
4. 拼接基目录与后缀 → `src/Service/UserService.php`。

**关键约定**：

- 命名空间前缀末尾的 `\` 与配置里的 `\\` 必须对应；
- 类名与文件名**大小写完全一致**——在 macOS / Linux 大小写敏感的文件系统上，大小写不符直接 Class not found；
- 一个前缀可映射到多个目录，Composer 按顺序查找，第一个命中的胜出。

`autoload-dev` 用于测试专用命名空间（如 `Tests\`），生产环境用 `--no-dev` 安装时不会包含。

## 4. dump-autoload 的优化选项

```bash
composer dump-autoload              # 重新生成加载器
composer dump-autoload -o           # 生成优化后的 classmap
composer dump-autoload -a           # 权威 classmap，找不到类不再退回 PSR-4 文件探测
```

| 选项 | 行为 | 权衡 |
|---|---|---|
| 默认 | PSR-4 按规则动态拼路径 | 灵活，但每次都要做字符串替换与文件存在性判断 |
| `-o` | 扫描类生成 classmap | 加载更快；新增类后必须重新 dump |
| `-a` | 权威 classmap，未命中直接失败 | 最快；但新增类忘记 dump 会直接 Class not found |

生产环境推荐 `composer install --no-dev -o`；追求极致可加 `-a`，但必须把 dump 纳入部署流程。

> 目录结构或 `composer.json` 变更后**必须重新 dump-autoload**——加载器里的映射是生成时固化的，不会运行时感知新目录。

## 5. 常见 Class not found 排查

| 现象 | 根因 | 处理 |
|---|---|---|
| 本地正常、服务器 404 | 未执行 `composer install` | 部署流程加入依赖安装 |
| 新增类后找不到 | 用了 `-o`/`-a` 但未重新 dump | `composer dump-autoload -o` |
| macOS 正常、Linux 报错 | 文件名大小写不符 | 统一类名与文件名大小写 |
| 命名空间能找到但方法不存在 | PSR-4 前缀映射错目录 | 检查 `composer.json` 前缀与路径 |
| 测试类找不到 | 用了 `--no-dev` 安装 | 测试环境不加 `--no-dev` |

## 6. 速查对照与清单

| 问题 | 结论 |
|---|---|
| 自动加载的底层 API？ | `spl_autoload_register()` |
| 现代项目用什么规范？ | PSR-4 |
| 全局函数怎么加载？ | `files` 策略 |
| 生产环境如何优化？ | `composer install --no-dev -o` |
| 改了命名空间要做什么？ | 重新 `composer dump-autoload` |
| 大小写重要吗？ | 是，类名与文件名必须完全一致 |

清单：

- [ ] `composer.json` 的 PSR-4 前缀与目录一一对应；
- [ ] 部署流程包含 `composer install --no-dev -o`；
- [ ] 新增类后本地与测试环境都重新 dump；
- [ ] 全局辅助函数才放进 `files`，避免无条件加载拖慢请求。

## 7. 一句话总结

**Composer 自动加载 = `spl_autoload_register` + PSR-4 的「类名到路径」翻译 + 生成时固化的映射表；所谓「找不到类」，绝大多数是映射没更新或大小写不一致。**
