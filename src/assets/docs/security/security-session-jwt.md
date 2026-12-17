---
title: 会话与凭证安全实战：Cookie、Session 与 JWT
navTitle: 会话与凭证安全
category: 安全
order: 2
description: 从会话固定/劫持到 JWT 撤销、算法混淆与存储选型，拆解凭证生命周期的攻击面与工程防御取舍
---

# 会话与凭证安全实战：Cookie、Session 与 JWT

> **适用场景**：设计登录态、评审认证逻辑、排查「用户莫名掉线 / Token 被盗用」时，能分清攻击发生在认证前还是认证后。
> **一句话结论**：**会话固定的核心防御是登录成功后重生成 Session ID；JWT 的核心矛盾是「真正的无状态 = 不可撤销」，所有撤销方案都必须引入某种状态。**

## 目录

- [1. Cookie 安全属性：五个开关各管什么](#1-cookie-安全属性五个开关各管什么)
- [2. Session 固定：认证前的 ID 植入](#2-session-固定认证前的-id-植入)
- [3. Session 劫持：认证后的 ID 窃取](#3-session-劫持认证后的-id-窃取)
- [4. JWT 撤销：无状态的代价](#4-jwt-撤销无状态的代价)
- [5. JWT 算法混淆：信任 Header 的灾难](#5-jwt-算法混淆信任-header-的灾难)
- [6. JWT 存储位置：XSS 与 CSRF 的反向制衡](#6-jwt-存储位置xss-与-csrf-的反向制衡)
- [7. 速查对照与上线清单](#7-速查对照与上线清单)
- [8. 一句话总结](#8-一句话总结)

---

## 1. Cookie 安全属性：五个开关各管什么

| 属性 | 防御目标 | 缺失时的风险 |
|---|---|---|
| **HttpOnly** | 阻止 JS 读取 `document.cookie` | XSS 可直接窃取 Session Cookie |
| **Secure** | 仅通过 HTTPS 传输 | HTTP 明文下遭中间人嗅探 |
| **SameSite** | 限制跨站请求携带 | CSRF 可利用自动携带的 Cookie |
| **Domain** | 限定可接收的域名 | 设置过宽导致子域读取父域 Cookie |
| **Path** | 限定发送的 URL 路径 | 同域不同路径页面拿到不该拿的 Cookie |

`HttpOnly` **不能**防 CSRF（Cookie 在 HTTP 请求中仍自动携带），也**不能**防网络嗅探（需配合 `Secure`）。它只防一件事：XSS 脚本读取 Cookie 的**值**。XSS 仍可执行已认证操作、读 DOM、记录键盘——这一点在评估 XSS 影响范围时不能混淆。

推荐配置与前缀强化：

```php
setcookie('session_id', $sessionId, [
    'httponly' => true,
    'secure'   => true,
    'samesite' => 'Lax',
    'path'     => '/',
    'domain'   => 'example.com',
]);
```

| 前缀 | 浏览器强制要求 | 效果 |
|---|---|---|
| `__Secure-` | 必须有 `Secure` | 防 HTTP 页面覆盖 Cookie |
| `__Host-` | 必须 `Secure`、无 `Domain`、`Path=/` | 完全锁定当前主机，防子域污染 |

> `SameSite=None` 必须同时设置 `Secure`，否则 Chrome 80+ 直接忽略该 Cookie。

---

## 2. Session 固定：认证前的 ID 植入

**会话固定不同于会话劫持**：攻击者不需要「偷」Session ID，而是在认证**之前**把一个已知的 ID 送给受害者，等待它被提升为已认证会话。

攻击链路：攻击者先访问登录页拿到 `sid=abc123` → 通过恶意链接或 XSS 诱导受害者携带该 ID → 受害者用它完成登录 → 服务端未更换 ID → 攻击者带着 `abc123` 请求，被当作已认证用户。

植入手段与防御：

| 植入手段 | 依赖条件 |
|---|---|
| URL 参数 `?PHPSESSID=abc123` | 服务端接受 URL 传 Session ID |
| XSS 设置 `document.cookie` | 站点存在 XSS |
| 子域写入 `.example.com` 宽 Domain Cookie | Cookie Domain 设置过宽 |

```php
// 登录成功后必须重生成 ID，并删除旧会话文件（true 不可省略）
session_regenerate_id(true);

// php.ini 两项关键配置
// session.use_only_cookies = 1   拒绝 GET/POST 中的 Session ID
// session.use_strict_mode  = 1   只承认服务端自己颁发的 ID（PHP 7.1+ 默认关闭）
```

`session.use_strict_mode` 是根本性防御：攻击者伪造的 ID 无法被激活。

---

## 3. Session 劫持：认证后的 ID 窃取

| 攻击向量 | 原理 | 前提 |
|---|---|---|
| 网络嗅探 | 抓明文 HTTP 流量中的 Cookie | 非 HTTPS / 开放 WiFi |
| XSS 窃取 | JS 读 `document.cookie` 外传 | 存在 XSS + 未设 HttpOnly |
| ID 预测 | 弱随机数推算合法 ID | 使用 `rand()` 等低熵来源 |
| 跨子域泄露 | 读宽 Domain Cookie | Domain = `.example.com` 且子域有漏洞 |
| URL 泄露 | 日志 / Referer 头带 ID | 服务端接受 URL 传参 |

三层防御：

1. **传输层**：全站 HTTPS + HSTS 防降级；
2. **Cookie 属性层**：`Secure` + `HttpOnly` + `SameSite=Lax`；
3. **服务端绑定层**：强随机 ID（`random_bytes`）、`use_strict_mode`、权限提升时重生成、异常 IP 变化时触发重认证。

服务端会话绑定的代价必须量化——**IP 硬绑定在移动网络 NAT、企业代理、CDN 场景会导致正常用户频繁掉线**；User-Agent 绑定会被浏览器静默升级打破，且攻击者可伪造。工程上通常用「异常变化触发重认证」替代硬绑定。

| 维度 | 会话固定 | 会话劫持 |
|---|---|---|
| 时机 | 认证**之前** | 认证**之后** |
| 行为 | 主动植入已知 ID | 被动获取合法 ID |
| 核心防御 | 登录后重生成 ID | 阻断 ID 泄露渠道 |

---

## 4. JWT 撤销：无状态的代价

JWT 的优势是无状态——服务端不查存储即可验签。但代价是**签发后在 `exp` 到期前无法主动失效**：改密码、注销、封号后旧 Token 仍可用。

> **真正的无状态 = 不可撤销。** 所有撤销方案都必须引入某种形式的状态。

| 方案 | 做法 | 代价 |
|---|---|---|
| **黑名单** | 撤销时把 `jti` 写入 Redis，验签后查黑名单 | 引入 Redis；TTL 必须等于 Token 剩余有效期 |
| **短 TTL + Refresh Token** | Access Token 15 分钟，撤销时吊销 Refresh | 窗口期内仍不可撤销，必须配合 Refresh 吊销 |
| **版本号** | 用户表 `token_version`，Token 携带版本号 | 每次请求需查版本（可 Redis 缓存）；递增会使**所有设备**失效 |

三个高频坑：

1. **短 TTL 不等于可撤销**——它只是缩小暴露窗口，不解决撤销本身；
2. **黑名单 `jti` 未设过期**——用 `SET` 而非 `SETEX`，条目永久积累撑爆 Redis；正确写法 `SETEX jti <剩余秒数> "1"`；
3. **版本号无法单设备注销**——递增影响全设备；若要按设备撤销需引入设备级 Refresh Token 表，实际退化为黑名单方案。

并发刷新场景：两台设备同时用同一 Refresh Token 刷新，第一个成功后旧 Token 作废，第二个会被判为重放并吊销整个 Token 家族，导致双双重新登录。缓解方式是用 Redis `SETNX` 加 5 秒刷新锁，或对「已使用未超时」的 Token 宽限一个请求。

---

## 5. JWT 算法混淆：信任 Header 的灾难

JWT 结构是 `Header.Payload.Signature`，三段 Base64Url 编码。**漏洞根源是服务端从 Token 的 Header 读取 `alg` 来决定验证算法，而不是在代码里硬编码预期算法。**

| 攻击 | 手法 | 后果 |
|---|---|---|
| `alg:none` | 把 Header 改为 `{"alg":"none"}` 并去掉签名（格式仍是 `Header.Payload.`，末尾有点） | 服务端不验签即放行，可伪造任意身份 |
| RS256→HS256 混淆 | 把 Header 改成 HS256，用**公开的 RSA 公钥**作为 HMAC 密钥重新签名 | 服务端若按 Header 切换算法，会用公钥验证通过 |

正确做法（以 `firebase/php-jwt` 为例）：

```php
use Firebase\JWT\JWT;
use Firebase\JWT\Key;

// 关键：主动传入期望算法，库不从 Header 读取；none 不在白名单会直接抛异常
$decoded = JWT::decode($token, new Key($publicKey, 'RS256'));
```

- 公钥通过 JWKS 公开**不是**风险——RSA 的设计前提就是公钥公开；风险来自把公钥误用作 HS256 密钥；
- 密钥存储应按算法类型严格隔离，避免运行时按算法名取错密钥槽；
- 黑盒检测：改 Header 为 `none` 去签名、或用公钥按 HS256 重签，若服务端仍返回 200 即存在漏洞。

---

## 6. JWT 存储位置：XSS 与 CSRF 的反向制衡

两类威胁在存储选择上互相制衡——**对一个的防御往往增加另一个的暴露面**。

| 存储位置 | XSS 风险 | CSRF 风险 | 说明 |
|---|---|---|---|
| `localStorage` | ❌ 高：JS 可读，XSS 直接窃取 | ✅ 低：不自动携带 | 需严格 CSP + 短 TTL 缓解 |
| `httpOnly Cookie` | ✅ 高：JS 读不到值 | ❌ 中：浏览器自动携带 | 必须叠加 CSRF Token / SameSite |
| **内存** | ✅ 最高 | ✅ 高 | 安全性最好但刷新即丢失 |
| **BFF Session** | ✅ 高 | ✅ 高 | 前端只持 Session，Token 留在服务端 |

高价值业务（金融、医疗）应考虑 BFF 架构：前端与浏览器之间只传 httpOnly Session，JWT 由 BFF 保管、走内网调用后端 API；BFF 被攻陷的影响范围是单用户会话，而非全量密钥。

其他可叠加手段：`Sec-Fetch-Site` 请求头做服务端校验（浏览器自动发送、JS 不可伪造，但老浏览器不支持）；`__Host-` 前缀 Cookie 配合 CSRF Token。

---

## 7. 速查对照与上线清单

| 攻击/问题 | 核心防御 | 常见失效点 |
|---|---|---|
| 会话固定 | 登录后 `session_regenerate_id(true)` | 忘记删旧 Session；允许 URL 传 ID |
| 会话劫持 | HTTPS + Cookie 三属性 + 强随机 ID | IP 硬绑定导致用户掉线 |
| JWT 不可撤销 | 黑名单 / 短 TTL+Refresh / 版本号 | `jti` 无过期；短 TTL 当撤销用 |
| 算法混淆 | 硬编码预期算法 | 从 Header 读 `alg`；公钥复用为 HS256 密钥 |
| Token 存储 | 按威胁模型选，高价值用 BFF | 认为 httpOnly 能防所有 XSS |

上线清单：

- [ ] 登录成功调用 `session_regenerate_id(true)`，并启用 `use_strict_mode`；
- [ ] 会话 Cookie 设置 `HttpOnly` + `Secure` + `SameSite=Lax`；
- [ ] JWT 解码时显式传入期望算法，算法白名单不含 `none`；
- [ ] 撤销机制中 `jti` 设 TTL，Refresh Token 支持吊销；
- [ ] 状态变更接口叠加 CSRF Token（`hash_equals` 比较）。

## 8. 一句话总结

**Session 安全的关键是「认证前后换 ID、全程不信任客户端给的 ID」；JWT 安全的关键是「算法硬编码不信任 Header、想要撤销就必须引入状态」；存储位置没有完美答案，只有与威胁模型匹配的取舍。**
