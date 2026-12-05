# Pi Desktop WebSocket 中继

一个 Node.js 容器承载手机与桌面的 WSS 远控流量。两端主动连接 `wss://relay.example.com/relay`，服务端按房间转发端到端握手和密文，不运行 WebRTC、STUN 或 TURN，也不需要桌面开放公网入站端口。配合已有的 [WebRTC 服务](../webrtc/README.md)，新版客户端先通过 WSS 提供服务，再在后台验证 P2P，并在空闲时切换；WSS 保留为备用连接。

```text
手机 ── WSS/TCP 443 ── relay 容器 ── WSS/TCP 443 ── 桌面本地远控服务
```

## 单容器启用

1. 准备可运行 Docker Compose 的 Linux 服务器，将自己的域名指向公网地址；在腾讯云安全组和服务器防火墙放行 TCP 443。已有服务占用 443 时，使用下面的反向代理方式。
2. 复制 `.env.example` 为 `.env`，运行 `openssl rand -hex 32` 生成独立的注册密钥，填写 `PIDESKTOP_RELAY_REGISTRATION_TOKEN`。不要把真实密钥提交到仓库。默认关闭公开注册。
3. 把对应域名的完整证书链和私钥放到 `tls/fullchain.pem`、`tls/privkey.pem`，确保容器的非 root `node` 用户可读取。`tls/` 已被本目录的 `.gitignore` 排除。证书由既有证书工具签发和续期；本容器不申请证书。
4. 启动并验证：

```sh
docker compose up -d --build
curl --fail https://relay.example.com/healthz
docker compose ps
docker compose logs --tail=50 relay
```

桌面配置中继地址 `wss://relay.example.com/relay` 和注册密钥，连通后用手机扫描新生成的二维码。镜像仅包含服务与锁定依赖，证书和 `.env` 不进入镜像；不需要数据库、Redis 或 TURN 容器。配置使用 bridge 网络、单服务和非 root 进程。容器健康检查仅检查本机进程，实际公网验证仍应使用上面的 `curl`。

证书续期后运行 `docker compose restart relay`。更新服务时运行 `docker compose up -d --build`；停止用 `docker compose down`。重启会断开现有连接，两端通过重连恢复，服务不保存业务包或离线消息。

## 自动 TLS：Linux Docker Compose

`compose.caddy.yaml` 是独立的双容器方案：Caddy 负责申请与续期证书，relay 继续使用本目录的 Dockerfile。它面向 **Linux Docker Engine**，两个容器使用 host 网络；不要与上面的 `compose.yaml` 合并或同时启动。确认宿主机 TCP 80、443、回环 8796 没有被其他服务占用，云安全组和宿主机防火墙允许外部 TCP 80、443，服务器可以访问 Let's Encrypt。

在本目录执行：

```sh
cp caddy.env.example .env.caddy
openssl rand -hex 32
# 编辑 .env.caddy：填写 RELAY_HOST 和上面生成的注册密钥。
docker compose --env-file .env.caddy -f compose.caddy.yaml config --quiet
docker compose --env-file .env.caddy -f compose.caddy.yaml up -d --build
docker compose --env-file .env.caddy -f compose.caddy.yaml ps
```

`RELAY_HOST` 填域名或固定公网 IPv4，不带协议、端口或路径；域名必须已经解析到服务器。`Caddyfile.example` 通过环境变量读取该值，无需把真实地址写进模板。默认是私有服务，桌面填写相同注册密钥；公开客户端服务需明确把 `PIDESKTOP_RELAY_ALLOW_PUBLIC=true`，并将注册密钥留空，继续采用上文的容量与配额限制。

relay **只绑定 `127.0.0.1:8796`**，仅信任来自回环的反向代理；Caddy 覆盖 `X-Real-IP` 后转发。对公网的监听只有 TCP 80 和 443：80 用于证书验证和 HTTPS 跳转，443 用于 WSS；管理 API 已关闭，HTTP/3 未启用。host 网络不会提供 bridge 网络隔离，因此保留回环绑定和最小 capabilities，不要把 relay 改绑 `0.0.0.0`。此通用模板与使用独立 bridge 网络、固定代理地址的实例配置不同，两者提供相同的 TLS 和业务入口。

这里固定使用 Caddy `2.11.9-alpine` 与 Let's Encrypt `shortlived` profile，支持域名和公网 IP 证书。`default_sni` 为不发送 SNI 的 IP 客户端选择正确证书；证书与 ACME 状态保存在 `caddy_data` 卷中，Caddy 自动续期并加载，无需定时重启 relay。不要在日常更新时删除这些卷。[Caddy 默认 SNI](https://caddyserver.com/docs/caddyfile/options#default-sni) · [Let's Encrypt 短期与 IP 证书](https://letsencrypt.org/2026/01/15/6day-and-ip-general-availability)

首次签发可能需要等待。将下面地址替换为 `.env.caddy` 中的主机名或 IP，并从服务器外部验证；不要使用 `curl -k` 跳过证书校验：

```sh
curl --fail https://relay.example.com/healthz
docker compose --env-file .env.caddy -f compose.caddy.yaml logs --tail=50 ingress relay
```

桌面中继地址为 `wss://<RELAY_HOST>/relay`。健康检查通过后，还需完成手机真实配对、业务请求与断线回退测试。更新应用代码使用同一条 `up -d --build`；停止本项目使用 `docker compose --env-file .env.caddy -f compose.caddy.yaml down`，不加 `--volumes`，以保留证书状态。需要恢复服务时再次执行 `up -d --build`。

## 使用现有 HTTPS 反向代理

已有 Nginx、Caddy 或腾讯云 HTTPS 入口时，清空 `.env` 中两个 `PIDESKTOP_RELAY_TLS_*` 值，设置 `PIDESKTOP_RELAY_ALLOW_INSECURE_HTTP=true`。把 Compose 的端口改为 `127.0.0.1:8796:8796`，并移除 `volumes`；容器内 HTTP 只供可信反向代理访问。不要把明文中继端口开放到公网。

同一服务器上 Nginx HTTPS 站点的示例：

```nginx
location = /relay {
    proxy_pass http://127.0.0.1:8796;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header X-Real-IP $remote_addr;
    proxy_read_timeout 75s;
    proxy_send_timeout 75s;
    proxy_buffering off;
}

location = /healthz {
    proxy_pass http://127.0.0.1:8796;
}
```

默认不信任 `X-Real-IP`。需要按真实客户端 IP 限流时，将服务端实际看到的可信反代来源 IP 填入 `PIDESKTOP_RELAY_TRUSTED_PROXY_IPS`，多个地址以逗号分隔；Docker bridge 场景可能是宿主机网关地址，应先确认实际地址。反代必须覆盖 `X-Real-IP`，且明文端口必须只能由可信入口访问。未设置时所有经过同一代理的连接共享该代理的 IP 配额。

## 认证与协议

协议版本为 `1`，WebSocket 路径固定 `/relay`。主机首包是 `{type:"host",version:1,room,token,joinToken,registrationToken?}`；`token` 和 `joinToken` 为相互独立的 64 位小写十六进制值，`room` 是 `SHA-256(token 的 UTF-8 文本)` 的前 32 位十六进制字符。私有部署还必须给出独立的 `registrationToken`。同房间同时注册会拒绝新连接，不会挤掉现有桌面。

手机以 `{type:"join",version:1,room,joinToken}` 加入；收到 `{type:"joined",id}`，桌面收到 `{type:"peer",id}`。数据以 `{type:"packet",id,payload}` 转发，`payload` 为有界对象（深度不超过 16 层、节点不超过 4096 个），服务端不解释其内容。手机只能使用自己的连接 ID，桌面只能投递给本房间的在线连接。`{type:"leave",id}` 清理连接，对端收到 `left`。认证后可发送 `{type:"ping"}`，服务回复 `{type:"pong"}`。

WSS 负责公网链路加密，业务内容仍由桌面和手机的端到端握手、身份验证与加密保护。注册密钥、加入凭据和端到端密钥必须分离。不要把凭据放进 WebSocket URL，或通过中继公开桌面任意本地端口。服务仅保留连接与路由状态，日志不输出业务包、凭据或客户端地址。

公开分发时，可以明确启用 `PIDESKTOP_RELAY_ALLOW_PUBLIC=true`，允许桌面使用自己的设备凭据注册；不能把私有注册密钥内置在公开安装包里。启用前应根据实际用户量核算流量和容量。

## 容量与流量

WSS 为当前业务线路时，远程消息、会话快照和附件都经过服务器，公网出口带宽与流量随使用量增长。切换至 P2P 后，业务数据走直连，备用 WSS 保留心跳和必要控制消息，不接收持续的业务事件；恢复到 WSS 时会重新取得会话快照。不能只按照聊天文字估算：图片与长历史会显著增大首包。两端压缩后再加密可减少可压缩数据的传输量，云端无需解密。

当前默认上限：整机 128 条 WebSocket、64 个桌面房间；每 IP 24 条连接、8 个房间；每个桌面最多 8 个手机连接。帧上限 128 KiB，单个 `payload` 上限 100 KiB，单连接待发送缓冲最多 2 MiB。

流量与帧数使用令牌桶：每连接持续补充 4 MiB/秒和 256 帧/秒，允许最多 64 MiB 或 4096 帧的短时突发；每房间双向合计持续补充 16 MiB/秒，允许 128 MiB 突发。这让合法的大首包在快速网络上完成，而持续超额发送仍会断开。突发额度是传输预算，不会为其分配同等内存；待发送队列仍受 2 MiB 硬上限保护。额度与队列限制不保证实际可用带宽。

握手须在 8 秒内完成；服务每 25 秒发送 WebSocket ping，未响应连接会清理。升级握手按 IP 限制为每分钟 120 次。容量常量位于 `server.mjs`，调整时应同时评估容器内存、文件描述符、代理连接数与公网带宽。默认 Compose 的容器内存上限为 512 MiB。

## 升级与迁移

启用 WSS 与 P2P 双线路需要桌面和手机都升级，再扫描一次新生成的 WSS 配对二维码。生成时桌面的 WSS 和 WebRTC 信令必须均显示在线，二维码才会附带可选的 `p2p` 信息。新版手机保存两条线路及各自的桌面身份和密钥；旧版 WSS 客户端忽略新增参数，仍按 WSS 配对。只更新服务器或只 OTA 桌面不能给已保存的手机配对补上 P2P 线路。

已有信令、STUN 和 TURN 服务可以继续使用，WSS 中继可以部署在另一台服务器。双线路功能使用既有 WebRTC 协商协议，不要求把两套服务迁到同一台机器。保留信令服务以支持后台 P2P；旧 WebRTC 配对仍使用原地址。此目录的启停命令不会操作 `deploy/webrtc` 的容器。桌面 OTA 继续使用项目既有 GitHub 更新渠道，更新包不经 WS 中继传输。

### 连接与切换行为

- 双线路配对先连接 WSS，首次使用不等待后台 P2P 打洞。P2P 探测失败时继续使用 WSS。
- 后台连接完成桌面身份验证和会话授权后，还要确认选中的 ICE 路径是真正的直连。TURN 路径、未知路径或测得 RTT 明显劣于当前 WSS 时不切换。
- 切换采用先建立新连接、再转移业务的方式。当前会话为 busy、存在未完成 RPC 或尚未达到稳定空闲窗口时，保持原连接；首版不主动迁移正在进行的流式回复。主动切换还要求两条线路的快照序号一致，保留手机已加载的历史和阅读位置。
- P2P 承担业务后，WSS 进入备用状态。连接失效时尝试激活备用 WSS，并用新快照恢复会话；结果未知的 RPC 不自动重发，避免重复执行命令。
- 桌面未声明切换能力、仅保存一条线路或生成二维码时 WebRTC 尚未在线时，继续使用现有单线路流程。线路重试有冷却时间，避免网络波动时反复切换。

### 随桌面 OTA 预配置

将发布仓库变量 `PI_DESKTOP_DEFAULT_RELAY_URL` 设为完整的 `wss://relay.example.com/relay`。发布工作流会把它编入 Windows、macOS 和 Linux 桌面包；启用手机远控后自动连接，WSS 中继在线时作为默认配对线路。手动填写的地址优先，清空地址可关闭该线路。需要后台 P2P 时，同时保留 `PI_DESKTOP_DEFAULT_WEBRTC_URL` 或手动配置的信令地址，等待两套服务在线后生成 WSS 二维码。清空 WebRTC 信令地址会停止该桌面的 P2P 能力。

迁移期间保留原 `PI_DESKTOP_DEFAULT_WEBRTC_URL` 发布变量及其信令/TURN 服务；使用旧版内置地址的桌面配置可能没有单独保存该地址。

公开安装包只能内置地址，不能内置服务器私有注册密钥。官方公开服务需明确开启公开注册并设置合适的配额；私有自建服务由用户在桌面填写注册密钥。桌面保存时使用系统安全存储加密，二维码不包含注册密钥。

先部署并验证服务，再发布带此功能的桌面和手机版本。Windows Setup 可沿用软件内更新，Portable 仍需手动替换；Android 需安装同版本新 APK，再扫描桌面新的中继二维码。安装包和更新元数据继续通过 GitHub Releases 的 HTTPS 下载渠道分发，不使用中继带宽。

## 开发验证

```sh
npm ci --no-audit --no-fund --ignore-scripts
npm test
```

本目录测试使用本地真实 WebSocket，覆盖注册与加入认证、房间隔离、拒绝抢占、断开与重连、限额和队列清理。双线路配对、备用连接与切换测试位于项目根目录 `tests/` 和 `apps/mobile/tests/`。CI 还会构建 Docker 镜像。上线前仍需从外部网络验证域名证书、代理、P2P 直连、WSS 回退、busy 状态下不切换及蜂窝网络恢复；本文描述配置和验收方法，不代表已完成生产或真机验收。
