# 已知问题

1. **magpie plugin-host 崩溃循环（环境级，阻断 GUI）**
   - 现象：AI管理站页面停留加载动画；浏览器直连服务端口 ERR_CONNECTION_REFUSED，shell 侧却可 200。
   - 证据：app.log 中 host 每数秒重启；ping instance id 变化。
   - 影响：GUI 无法稳定渲染；服务 API 本身正常。
   - 归属：magpie 0.1.6157 core/plugin-host，非本插件。
   - 缓解：等待 magpie 修复；或临时用独立进程启动服务（`node index.mjs`）供浏览器验收。

2. **sub2api  refresh_token 轮换**：若上游一次性轮换 refresh_token，旧 token 失效后需重新登录；已做 401 重试与错误归类。

3. **new-api 会话过期**：依赖 cookie 有效期；过期后走重登录协议，需用户凭据。

4. **额度账本为本地估算**：非上游权威账单，仅用于去重与趋势展示。