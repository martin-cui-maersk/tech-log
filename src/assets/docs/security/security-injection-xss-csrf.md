---
title: Web 注入与跨站攻击实战：SQL 注入、XSS、CSRF
navTitle: 注入与跨站攻击
category: 安全
order: 1
description: 从攻击原理到纵深防御，系统拆解 SQL 注入、XSS、CSRF 的根因、绕过手法、正确防御姿势与 PHP 落地代码
---

# Web 注入与跨站攻击实战：SQL 注入、XSS、CSRF

> **适用场景**：写接口、做代码评审、面试被问「怎么防注入/XSS/CSRF」时，能讲清**根因**而不只是背一个函数名。
> **一句话结论**：**三类攻击的共同根因都是「信任了不可信输入」——SQL 注入是数据与结构未分离，XSS 是输出未按上下文转义，CSRF 是浏览器自动携带凭证。**

## 目录

- [1. SQL 注入：数据与 SQL 结构分离](#1-sql-注入数据与-sql-结构分离)
  - [1.1 根因与攻击向量](#11-根因与攻击向量)
  - [1.2 防御手段对照](#12-防御手段对照)
  - [1.3 ORM 的安全幻觉](#13-orm-的安全幻觉)
  - [1.4 二阶注入与最小权限](#14-二阶注入与最小权限)
- [2. XSS：按输出上下文转义](#2-xss按输出上下文转义)
  - [2.1 三种类型对照](#21-三种类型对照)
  - [2.2 防御纵深](#22-防御纵深)
  - [2.3 CSP 的正确配置](#23-csp-的正确配置)
- [3. CSRF：凭证自动携带的副作用](#3-csrf凭证自动携带的副作用)
  - [3.1 攻击原理](#31-攻击原理)
  - [3.2 三种防御手段对照](#32-三种防御手段对照)
  - [3.3 SameSite 三值行为](#33-samesite-三值行为)
- [4. 三类攻击的速查对照](#4-三类攻击的速查对照)
- [5. 上线检查清单](#5-上线检查清单)
- [6. 一句话总结](#6-一句话总结)

---

## 1. SQL 注入：数据与 SQL 结构分离

### 1.1 根因与攻击向量

SQL 注入的根本原因是**把用户输入直接拼进 SQL 字符串**，数据被数据库引擎当作 SQL 语法解析。

```php
// 错误：输入 1 OR 1=1 可绕过认证
$sql = "SELECT * FROM users WHERE id = " . $_GET['id'];
```

预处理之所以是根本手段：先编译带占位符的 SQL 模板，`execute()` 传入的参数在**协议层**作为纯数据传递，不会被重新解析成 SQL。即使参数是 `'; DROP TABLE users--`，也只会被当作一个普通的字符串字面量。

### 1.2 防御手段对照

| 防御手段 | 原理 | 局限 |
|---|---|---|
| **PDO 预处理（首选）** | SQL 模板先编译，参数在协议层作为纯数据 | 占位符之外的拼接不受保护 |
| **字符串转义**（`addslashes` 等） | 对特殊字符加反斜杠 | 依赖字符集配置，GBK 等多字节编码可绕过；手动操作易遗漏 |
| **输入白名单校验** | 限制输入为合法字符集（如纯数字 ID） | 仅适用于结构固定、可枚举的字段，不可替代预处理 |

`bindParam` 与 `bindValue` 的差异在循环中尤其重要：

```php
$stmt = $pdo->prepare('INSERT INTO log (user_id, action) VALUES (:id, :action)');

// 错误：bindParam 绑定引用，循环中所有行最终都绑定最后一次的值
foreach ($rows as $row) {
    $stmt->bindParam(':id', $row['id']);
    $stmt->execute();
}

// 正确：bindValue 绑定当前值，或直接把数组传给 execute()
foreach ($rows as $row) {
    $stmt->bindValue(':id', $row['id'], PDO::PARAM_INT);
    $stmt->execute();
}
```

### 1.3 ORM 的安全幻觉

Eloquent 等 ORM 的默认查询构建方法走预处理，但以下「逃生通道」**不做参数化**：

| 危险方法 | 风险 |
|---|---|
| `whereRaw('age > ' . $input)` | 原始 SQL 片段直接拼接 |
| `orderByRaw($_GET['sort'])` | 排序字段由用户控制，`ORDER BY` 无法参数化 |
| `DB::statement($sql)` | 完整语句直接执行，绕过所有 ORM 保护 |

正确姿势：值用 `whereRaw('age > ?', [$input])` 绑定；**列名、表名、排序字段无法参数化**，必须用白名单校验后插入：

```php
$allowed = ['name', 'created_at', 'score'];
$col = in_array($_GET['sort'] ?? '', $allowed, true) ? $_GET['sort'] : 'created_at';
$query->orderByRaw($col . ' DESC');
```

> 为什么 `ORDER BY` 不能用占位符？参数绑定只作用于**值**，而 `ORDER BY` 后面是**列名或表达式**，数据库不允许把标识符当值绑定。

### 1.4 二阶注入与最小权限

数据入库时已转义，从数据库读出后未再次处理便直接拼入 SQL，注入会在「第二次使用」时触发。例如用户名 `admin'--` 安全入库，但修改密码功能从库里读出后拼进 `UPDATE`，触发注入。**防御要点是所有 SQL 拼接处一律预处理，而不是只在入口处防御。**

最后一道屏障是**最小权限**：只读业务账号不授予 `DELETE` / `DROP`，即使注入成功也能限制破坏范围。

---

## 2. XSS：按输出上下文转义

### 2.1 三种类型对照

| 类型 | 攻击载体位置 | 触发条件 | 危害 |
|---|---|---|---|
| **反射型** | URL 参数 | 用户点击构造的恶意链接 | 中（需诱导点击） |
| **存储型** | 数据库 | 所有访问该页面的用户自动触发 | 高（无需诱导） |
| **DOM 型** | 客户端 JS 逻辑 | JS 读取 URL / 输入直接写入 DOM | 中（服务端无感知） |

DOM 型的恶意载荷通常在 URL Hash 中（`#` 后面的内容不发送到服务端），或用 `innerHTML` 写入，HTTP 请求里没有恶意内容，**服务端和 WAF 都无从检测**。防御必须在前端避免把不可信数据写进 `innerHTML` / `document.write`，改用 `textContent`。

### 2.2 防御纵深

| 手段 | 说明 | 适用场景 |
|---|---|---|
| **输出转义** | `htmlspecialchars()` 把 `<>&"'` 转为实体 | 服务端渲染的所有输出 |
| **CSP** | `Content-Security-Policy` 限制脚本来源 | 全局防御，降低 XSS 实际危害 |
| **HttpOnly Cookie** | 禁止 JS 读取 Cookie | 会话 Cookie 必须开启 |
| **输入验证** | 拒绝非法字符 | 辅助手段，不能替代输出转义 |
| **DOM 安全 API** | `textContent` 代替 `innerHTML` | 客户端渲染 |

**为什么输入过滤不能替代输出转义**：同一份数据可能被用在 HTML、JS、SQL 等不同上下文，每种上下文的危险字符不同——HTML 上下文用 `htmlspecialchars`，JS 上下文用 `json_encode`，SQL 用参数绑定。在入口处统一过滤无法覆盖所有出口。

```php
// 正确：输出时转义，显式指定字符集（PHP 8.1+ 推荐加 ENT_SUBSTITUTE）
echo htmlspecialchars($userInput, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');

// 错误：漏传 ENT_QUOTES 时单引号属性仍可被突破
// echo '<input value="' . htmlspecialchars($x) . '">';
```

### 2.3 CSP 的正确配置

```
Content-Security-Policy: default-src 'self'; script-src 'self' https://trusted.cdn.com; object-src 'none'
```

- `default-src 'self'`：默认只允许同源资源；
- `script-src`：只允许同源脚本和指定 CDN；
- `object-src 'none'`：禁止 Flash 等插件（常见 XSS 利用路径）。

**最常见的错误配置是 `script-src 'unsafe-inline'`**——允许页面内联脚本，等于让 CSP 对 XSS 形同虚设。

---

## 3. CSRF：凭证自动携带的副作用

### 3.1 攻击原理

跨站请求伪造的核心：浏览器访问目标站点时会**自动携带该站点的 Cookie**，服务端无法区分请求是否来自用户的真实操作。攻击者在第三方页面构造一个自动提交的表单或 `<img>` 请求，就能以已登录用户身份执行非预期操作。

```html
<!-- 恶意页面中，用户访问时自动触发 -->
<img src="https://bank.com/transfer?to=attacker&amount=1000">
```

### 3.2 三种防御手段对照

| 防御手段 | 原理 | 局限 |
|---|---|---|
| **同步器 Token** | 服务端下发随机 Token，提交时验证一致性 | Token 泄露则失效；需服务端存储或签名 |
| **SameSite Cookie** | 浏览器限制第三方上下文携带 Cookie | Lax 下顶层 GET 导航仍携带 |
| **Referer 校验** | 验证请求来源是否属于本站 | Referer 可被降级剥离或被隐私工具屏蔽 |

PHP 的 Token 实践必须包含**恒定时间比较**：

```php
<?php
session_start();
if (empty($_SESSION['csrf_token'])) {
    $_SESSION['csrf_token'] = bin2hex(random_bytes(32));
}

function verifyCsrfToken (string $submitted): bool
{
    $stored = $_SESSION['csrf_token'] ?? '';
    // 不可用 ===：它在首个不同字符处短路，可被时序攻击逐字节猜测
    return $stored !== '' && hash_equals($stored, $submitted);
}

if ($_SERVER['REQUEST_METHOD'] === 'POST'
    && !verifyCsrfToken($_POST['csrf_token'] ?? '')) {
    http_response_code(403)
    exit('CSRF token mismatch');
}
```

### 3.3 SameSite 三值行为

| 值 | 跨站 POST | 跨站顶层 GET 导航 | 跨站 AJAX / iframe | 场景 |
|---|---|---|---|---|
| **Strict** | ❌ | ❌ | ❌ | 高安全，但跳转回本站时 Cookie 不携带 |
| **Lax**（默认） | ❌ | ✅ | ❌ | 平衡安全与体验，防大多数 CSRF |
| **None** | ✅ | ✅ | ✅ | 第三方嵌入，必须同时设 `Secure` |

> **GET 请求不应修改状态**：Lax 允许顶层 GET 导航携带 Cookie，若用 `/logout?confirm=1` 这类接口，仍存在 CSRF 风险；浏览器预加载、爬虫、代理缓存也可能意外触发状态变更。

---

## 4. 三类攻击的速查对照

| 攻击 | 根因 | 核心防御 | 常见失效点 |
|---|---|---|---|
| SQL 注入 | 数据与 SQL 结构未分离 | PDO 预处理 | ORM 的 `whereRaw` / `orderByRaw`；二阶注入 |
| XSS | 输出未按上下文转义 | 输出转义 + CSP + HttpOnly | 只做输入过滤；CSP 开了 `unsafe-inline` |
| CSRF | 浏览器自动携带 Cookie | CSRF Token + SameSite | Lax 下的 GET 改状态；Token 用 `===` 比较 |

## 5. 上线检查清单

- [ ] 所有 SQL 拼接处使用预处理，动态列名/表名走白名单；
- [ ] 数据库账号按最小权限授予，只读业务无写权限；
- [ ] 所有用户输入输出时按上下文转义，`htmlspecialchars` 带 `ENT_QUOTES`；
- [ ] Response 设置 CSP，且不含 `unsafe-inline`；
- [ ] 会话 Cookie 同时设置 `HttpOnly` + `Secure` + `SameSite=Lax`；
- [ ] 所有状态变更接口为 POST，并校验 CSRF Token（用 `hash_equals`）；
- [ ] 前端不用 `innerHTML` 渲染不可信数据。

## 6. 一句话总结

**SQL 注入靠预处理分离结构与数据，XSS 靠按输出上下文转义，CSRF 靠 Token 与 SameSite 补齐凭证自动携带的缺口——三者都必须在「不可信输入到达危险出口」的那一刻做防御，而不是在入口处一次性过滤。**
