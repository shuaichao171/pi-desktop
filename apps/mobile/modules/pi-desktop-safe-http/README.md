# PiDesktopSafeHttp

本地 Expo 原生模块，专供地址目录、设备身份检查及携带配对/访问凭据的 HTTPS 请求。Expo autolinking 默认扫描移动应用的 `modules/` 目录，无需安装 npm 依赖。

接口：`request(id, url, method, headers, body, maxBytes, timeoutMs)` 返回 `{status, body}`；`cancel(id)` 取消请求。仅允许 HTTPS、GET/POST 和 Accept、Authorization、Content-Type 头；最多 8 个请求并行、64 KiB 请求/响应正文、10 秒总期限。Android 在 OkHttp 发出请求前关闭 `followRedirects` 与 `followSslRedirects`；iOS 的 URLSession delegate 拒绝重定向请求。3xx 一律失败，不根据最终响应地址事后判断。响应流超过上限立即取消；不使用共享 Cookie、凭据缓存或日志。

`cancel` 保存最多 128 个、30 秒有效的取消标记，防止 bridge 排队导致取消先于请求到达原生层。模块销毁时取消全部请求。

此功能需要包含本模块的原生构建，不能通过仅更新 JavaScript 给旧 APK/IPA 或 Expo Go 补上。缺少模块时目录连接必须明确失败，不得退回 React Native 的全局 fetch 或当前 Expo fetch：这些实现不能可靠执行 `redirect: 'error'`。

Android 可用现有项目执行 `gradlew :pi-desktop-safe-http:compileDebugKotlin`；首次加入后需要重新执行原生自动链接/构建。iOS 需要 macOS/Xcode 环境执行正常 Pods 与应用构建。验收时使用自有 HTTPS 测试入口分别返回 301/302/303/307/308，验证跳转目标完全没有收到请求；同时覆盖分块超大响应、慢响应、开始前取消和进行中取消。
