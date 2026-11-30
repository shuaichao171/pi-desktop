# Pi Desktop 自建 WebRTC

Windows 和 Android 使用同版的 Pi Desktop。手机扫描一次性二维码时保存桌面公钥，之后每次连接都验证桌面对协商内容的签名。两端通过 VPS 交换 ICE 信令，优先直连，必要时使用 coturn 中转。配对码、访问令牌和对话通过 DTLS 加密的 DataChannel 传输。

从旧版 WebRTC 升级时，请一起更新信令服务、桌面端和手机端，然后重新生成二维码配对。

## VPS

1. 准备一台 Linux VPS，使用 Docker Compose。让 `relay.example.com` 和 `turn.example.com` 指向 VPS 的公网地址。TURN 域名需要直接解析到 VPS。
2. 把 `.env.example` 复制为 `.env`，把 `turnserver.conf.example` 复制为 `turnserver.conf`。生成两个独立的随机密钥，例如运行两次 `openssl rand -hex 32`。一个填到 `PIDESKTOP_WEBRTC_REGISTRATION_TOKEN`，另一个同时填到 `PIDESKTOP_TURN_SECRET` 和 coturn 的 `static-auth-secret`。替换示例域名，并用 VPS 网卡的本机 IPv4 替换两个监听地址占位符。
3. 把 TURN 域名的证书全链与密钥放入 `tls/fullchain.pem` 和 `tls/privkey.pem`，让容器中的 coturn 用户能够读取。证书续期后同步文件并重启 coturn。VPS 有一对一 NAT 时设置配置文件中的 `external-ip`，并为中继端口保留同端口映射。
4. 公网放行 `443/TCP` 用于 WSS 信令，`3478/UDP` 用于 STUN 和 TURN UDP，`5349/TCP` 用于 TURN TLS，以及 `49160–49259/UDP` 用于 TURN 中继。信令进程在 VPS 回环端口 `8795` 监听。用现有 HTTPS 服务把 `/webrtc` 和 `/healthz` 转发给它。

Nginx 站点内的示例配置如下。站点使用 `relay.example.com` 对应的证书。

```nginx
location = /webrtc {
    proxy_pass http://127.0.0.1:8795;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header X-Real-IP $remote_addr;
    proxy_read_timeout 75s;
}

location = /healthz {
    proxy_pass http://127.0.0.1:8795;
}
```

```sh
docker compose up -d --build
curl --fail https://relay.example.com/healthz
docker compose logs --tail=50 signaling coturn
```

如果目标网络只放行出站 TCP 443，可给 TURN 分配独立的公网地址，在该地址监听 TLS 443，并把 `PIDESKTOP_TURN_URLS` 中的 TLS 端口改为 443。信令 HTTPS 服务继续在原地址监听 443。

## 配对与验证

1. 在 Windows 打开「手机远控」，开启远程访问，监听模式可选「仅本机」。
2. 在「私网与公网穿透 → WebRTC（自有 VPS）」填 `wss://relay.example.com/webrtc` 和 VPS 注册密钥，点击「应用」。
3. 等待信令连通。在「手机配对」选择 WebRTC 并生成二维码，用 Android 的 Pi Desktop Remote 扫码。已保存的主机在重启后仍可按这条线路连接。
4. 用蜂窝网络打开一条会话。手机「主机」页在取得 ICE 统计后会显示 `WebRTC · P2P` 或 `WebRTC · TURN`。再用限制 UDP、允许 TURN TLS 出站端口的网络测试应急中转。用实际打开会话及发送消息确认 HTTP 配对和实时通知都已连通。

停止本服务可执行 `docker compose down`。桌面清空 WebRTC 信令地址并应用可关闭该线路。

## 弱网传输

新版手机会在第一条 DataChannel HTTP 请求中声明支持 `deflate-base64-v1`。桌面收到声明后，对超过 8 KiB 且压缩后至少节省 10% 的下行帧使用无损压缩，覆盖连接首包、会话切换和 RPC 返回；消息、工具输出和附件内容保持完整。小帧和不适合压缩的数据继续使用原格式。两端更新后自动启用，任一端为旧版时维持原格式，无需更改信令或 TURN 配置。

发送缓冲持续下降时允许慢速传输，20 秒无进展才判定停滞；单次等待缓冲下降最多 120 秒。手机的首包接收仍有 10 秒无数据和 120 秒总时限。桌面诊断日志中的 `webrtc.transport` 会记录 `send-stalled`、`send-buffer-timeout`、`session-startup-timeout` 等原因码，不记录消息正文、地址或凭据。图片占比较高的会话仍可能传输较慢，后续可通过按需加载附件和历史分页继续降低首包体积。

## 公开版默认服务

将 GitHub 仓库的 `PI_DESKTOP_DEFAULT_WEBRTC_URL` 变量设为完整的 `wss://` 信令地址。桌面发布包会内置这个地址，用户启用手机远控后自动连接并优先使用 WebRTC。手机配对仍需使用二维码和支持公开信令协议的同版 App。

在信令服务上同时启用 `PIDESKTOP_WEBRTC_ALLOW_PUBLIC=true` 和 `PIDESKTOP_WEBRTC_TRUST_LOCAL_PROXY=true`，保持信令只监听回环，并让 Nginx 覆盖 `X-Real-IP`。设备用独立的注册凭据认领自己的房间，手机凭配对信息请求短时 TURN 凭据。为 coturn 配置会话配额和总带宽后再启用公开注册。手动配置的私有服务仍可使用注册密钥。
