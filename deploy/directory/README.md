# Pi Desktop 地址目录

这是独立的地址登记与查询服务。桌面发布短期有效、由设备 Ed25519 密钥签名的 HTTPS 地址；手机凭独立读取令牌获取记录，再直接连接桌面地址。服务器只保存小型地址记录，**不接收聊天、附件、会话快照、信令或其他业务数据，不连接、探测或代理记录里的地址**。

```text
桌面 ── PUT 签名地址租约 ──→ 目录服务 ←── GET 地址记录 ── 手机
桌面 ←──────────────── HTTPS / WSS 业务直连 ─────────── 手机
```

本目录不导入 `deploy/relay`，也没有 `/relay` 或 `/webrtc` 路由。此部署不会启用 WSS 中继，不改动既有中继部署；未来需要自用中继时，单独部署和配置。桌面的 HTTPS 地址需由既有入口提供，目录服务本身不会创建公网入口或实现 NAT 穿透。

## 部署

运行环境为 Node.js ≥ 22.19，使用内置 HTTP、加密模块，无运行时 npm 依赖。`compose.yaml` 面向 Linux Docker Engine，使用 host 网络，HTTP 服务固定绑定 `127.0.0.1:8797`，由已有 HTTPS 反向代理对外提供服务。

```sh
cp .env.example .env
openssl rand -hex 32
# 将生成值填写到 .env 的 PIDESKTOP_DIRECTORY_REGISTRATION_TOKEN。
docker compose config --quiet
docker compose up -d --build
docker compose ps
curl --fail http://127.0.0.1:8797/healthz
```

默认只允许持有独立注册密钥的桌面上报。不要将这个密钥写入公开安装包、二维码、URL 或日志。`PIDESKTOP_DIRECTORY_ALLOW_PUBLIC=true` 仅用于明确需要公开登记的部署：它解除上报准入密钥要求，仍要求设备签名、严格字段校验和全部配额。查询始终需要读取令牌。

已有 Nginx HTTPS 站点可以配置：

```nginx
# http {} 级别；名称与现有站点配置不得冲突。
limit_req_zone $binary_remote_addr zone=pi_directory:1m rate=2r/s;

# HTTPS server {} 内；证书由已有站点管理。
location ~ ^/v1/devices/[a-f0-9]{64}$ {
    client_max_body_size 4k;
    client_body_timeout 5s;
    limit_req zone=pi_directory burst=8 nodelay;
    limit_req_status 429;
    access_log off;
    proxy_pass http://127.0.0.1:8797;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_connect_timeout 2s;
    proxy_read_timeout 5s;
    proxy_send_timeout 5s;
}

location = /healthz {
    access_log off;
    proxy_pass http://127.0.0.1:8797;
    proxy_set_header X-Real-IP $remote_addr;
}
```

仅将代理实际来源 IP 加入 `PIDESKTOP_DIRECTORY_TRUSTED_PROXY_IPS`，并由代理覆盖 `X-Real-IP`。未被信任的转发头不会影响 IP 配额。示例配置假设反代与服务位于同一 Linux 主机；服务拒绝绑定公网地址。不要在本目录的专用站点增设通配代理到设备地址。

对外使用 `https://directory.example.com` 这样的 HTTPS 根地址。手机和桌面必须使用相同目录协议；部署目录服务不会自动改变已安装客户端。公网验证可请求 `/healthz`，无需发送注册密钥或读取令牌。更新继续执行 `docker compose up -d --build`；停止执行 `docker compose down`。服务器只保存内存租约，重启后桌面下一次续租恢复登记。

## 协议与信任

### 桌面与手机配置

1. 桌面「手机远控 → 高级设置 → 地址同步」填写目录 HTTPS 根地址和私有部署的注册密钥，应用后使用地址同步模式。选择 Cloudflare 快速隧道或已有固定隧道；未安装 `cloudflared` 时需使用现有的下载安装入口。地址同步设置本身不会安装软件或自动启动隧道。
2. 官方发布包通过仓库变量 `PI_DESKTOP_DEFAULT_DIRECTORY_URL` 内置默认目录地址；官方目录开放注册，用户不必填写地址和注册密钥，发布仅受签名校验、限流与配额约束。自托管时在设置中填写自己的地址即可覆盖默认值；此变量仅包含公开 HTTPS 地址，注册密钥不编入安装包，私有部署需另行填写注册密钥。
3. 桌面与手机都更新后重新扫码。新二维码固定设备公钥和独立查询权限；旧配对不会自动获得这些信任信息。查询权限保存在手机安全存储中，地址目录不接收业务访问令牌或配对码。
4. 新安装默认使用地址同步模式。从旧版本升级的桌面保留升级前实际在用的 WSS/WebRTC 线路，已配对的手机照常连接；在设置页应用地址同步后才切换到地址同步模式并关闭这两条线路，此时需用新版手机 App 重新扫码，切换后仍可在同一位置改回旧版线路。目录配对的手机不会把 WSS/WebRTC 作为回退。旧中继服务代码和部署文件保留；更新源码不会自动停止线上旧容器，需要部署时按既有服务归属处理。

手机每次连接尝试先查询目录（相同设备至少间隔 10 秒、合并并发查询，最长等待 1.5 秒），正常连接后不轮询。查询临时失败可使用未过期、已验签的记录；过期地址不能继续携带业务凭据。地址上的随机挑战必须证明仍是已配对设备，随后才提交配对码或访问令牌。记录失效不会强制切断仍在正常工作的连接。

扫码配对时会逐个尝试候选地址（可验证的 HTTPS 局域网/Tailscale 地址在前，Cloudflare 在后），不局限于二维码所选的那一条；某条地址不可达或身份不符就换下一条，配对码只提交给第一条通过随机挑战并核对环境标识的线路。连接时优先尝试可验证的 HTTPS 局域网/Tailscale 地址，再使用 Cloudflare；从 HTTPS 配对的凭据不会降级到明文 HTTP 局域网。桌面上报新地址或离线状态，平时每 45 秒续期；租约 120 秒到期。设备异常断电无法上报时，手机会通过短超时身份探测或租约过期判定不可用。

### HTTP 接口

- `PUT /v1/devices/:deviceId`：`Content-Type: application/json`，默认要求 `Authorization: Bearer <registrationToken>`，成功返回 `{"ok":true}`。
- `GET /v1/devices/:deviceId`：要求 `Authorization: Bearer <readToken>`；读取令牌为 32 字节随机值的 64 位小写十六进制编码。读取令牌错误和未知设备都返回 404；不提供设备列表。
- `GET /healthz`：返回 `{"ok":true}`，受全局、IP 和每日响应预算约束。
- 禁止 URL 查询参数、额外业务路由、CONNECT、WebSocket 升级和压缩请求体。

记录严格包含以下字段，额外字段会被拒绝：

| 字段 | 规则 |
| --- | --- |
| `version` | `1` |
| `deviceId` | 对设备原始 32 字节公钥计算 SHA-256，64 位小写十六进制 |
| `environmentId` | 1–128 个 JavaScript 字符，无首尾空白或控制字符 |
| `publicKey` | Ed25519 原始公钥，64 位小写十六进制 |
| `origin` | 规范化的公共 DNS HTTPS origin，或 `null` 表示暂时无地址 |
| `issuedAt` / `expiresAt` | 非负安全整数毫秒时间；有效期最多 120 秒，签发时间最多允许快 30 秒 |
| `revision` | 非负安全整数；同设备活跃租约只能升序更新 |
| `readTokenHash` | 对读取令牌的原始 32 字节计算 SHA-256，64 位小写十六进制 |
| `signature` | 64 字节 Ed25519 签名，128 位小写十六进制 |

签名消息为 JSON 数组 `['pi-desktop-directory-record-v1', version, deviceId, environmentId, publicKey, origin, issuedAt, expiresAt, revision, readTokenHash]` 的紧凑序列化，将所有 U+007F–U+FFFF UTF-16 代码单元替换为小写 `\uXXXX`，再按 ASCII 编码。实现与 `packages/shared/src/remoteDirectory.ts` 交叉测试。

记录不能包含 IP 地址、局域网/本地域名、用户凭据、路径、查询参数或 fragment；允许 HTTPS 非默认端口。域名校验是结构校验，服务不解析 DNS，也不探测目标。手机仍需校验已固定公钥的签名、设备和环境标识、租约期限与已见最高 revision，并使用新随机 nonce 验证目标桌面身份。

当前租约内，低 revision 和同 revision 不同内容返回 409；完全相同的重试可幂等成功。过期记录立即停止返回。服务重启或租约过期清理会丢失服务器端 revision 高水位，因此服务器本身不承诺永久拒绝所有旧签名；客户端高水位和目标 nonce 证明仍必不可少。注册密钥只控制谁可以占用目录，设备私钥与读取令牌各司其职。

查询令牌当前按桌面身份共享给已配对手机。撤销某一手机的业务会话会立即阻止其远控，但不会单独撤销它此前获得的地址查询权限；目录查询本身不授予业务访问权。

## 流量和容量

桌面地址变化时立即登记，正常每 45 秒续租，租约最长 120 秒；上报失败按 15、30、60 秒退避，之后最多每分钟重试一次。手机正常连接后不轮询；恢复连接时才查询，同一设备两次查询至少间隔 10 秒。业务数据不会经过目录服务。

默认限制如下，可在 `server.mjs` 中查看完整定义：

| 限制 | 默认值 | 环境变量后缀（统一前缀 `PIDESKTOP_DIRECTORY_`） |
| --- | --- | --- |
| 请求和单条记录大小 | 4 KiB | 固定 |
| 活跃租约数 | 1,024 | `MAX_RECORDS` |
| 全局请求速率 / 突发 | 20/秒 / 40 | `REQUESTS_PER_SECOND` / `REQUEST_BURST` |
| 每 IP 请求速率 / 突发 | 2/秒 / 8 | `IP_REQUESTS_PER_SECOND` / `IP_REQUEST_BURST` |
| 每设备请求速率 / 突发 | 2/秒 / 8 | `DEVICE_REQUESTS_PER_SECOND` / `DEVICE_REQUEST_BURST` |
| HTTP 连接 / 同时处理请求 | 128 / 32 | `MAX_CONNECTIONS` / `MAX_CONCURRENT_REQUESTS` |
| 每进程 24 小时响应预算 | 32 MiB | `RESPONSE_BYTES_PER_DAY` |

IP 和设备速率桶跨 HTTP 重连保留；跟踪表各有容量上限，空闲 60 秒后清理。每日预算计入成功与错误响应正文，并为每条响应预留 512 字节 HTTP 头开销；超额直接关闭连接，直到当前 24 小时窗口结束，不继续发送错误响应。健康检查也计入此预算，超额时会显示 unhealthy，但 Docker 的 `unless-stopped` 不会仅因 unhealthy 自动重启服务。

这是小规模私有目录的保守默认值。例如，每 45 秒成功上报一天共 1,920 次，仅上报响应按该预算约计 1 MiB/天/桌面；查询及健康检查另计。增加设备数量前按实际请求数调整预算。预算是进程内估算，**重启会重置，且不包含反代自身响应、TLS/TCP 和其他进程流量，不能替代云侧账单或出口限制**。建议在云平台设置流量告警，并为该专用入口设置合适的带宽限制。

服务只输出启动或字段名形式的配置错误，不记录地址、请求正文、设备标识或凭据。容器日志有大小上限。需要运行验证时，在仓库根目录执行：

```sh
node --test deploy/directory/server.test.mjs
```

测试覆盖查询与发布鉴权、跨模块签名互通、字段/体积/时效校验、伪造签名、revision 回滚和冲突、读取令牌轮换、过期释放容量、速率限制、响应预算，以及中继路由不存在。
