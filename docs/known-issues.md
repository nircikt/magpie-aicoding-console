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

5. **浏览器登录态直读的覆盖范围**：读取本机 Chrome/Edge 的 Local Storage；对星驰、贾维斯、Chatflows 的 `auth_user` 内嵌 Bearer 做严格白名单提取，Chrome 文件被独占锁定或权限不足时不做卷影副本兜底（lib 无 VSS 实现），而是按 EBUSY/EACCES/EPERM/ENOENT 分类记入扫描统计（busy/permission/missing），并提示完全退出 Chrome 后重试或改用调试浏览器。覆盖 AnyRouter、OmniAi、星驰API、ChatflowsAI、AgentRouter、轻享AI、AI福利站、贾维斯 8 个站点；不读取密码库或把任意 Cookie 猜成令牌。CDP 备用路径同样只读取明确白名单 Local Storage 键。AgentRouter 的浏览器访问令牌仅能查余额，签到需手动退出重登或使用密码路径；KEY RUO 保持 Telegram 手动。登录态为一次性快照，续期/换设备后需重新读取。

6. **受限 iframe 的原生交互限制（已修复）**：magpie 页面沙箱不提供 `allow-modals` / `allow-forms` 时，原生 `confirm` 返回 false、`prompt` 返回 null，原生表单 submit 不触发。删除/分组/标签改用页面内对话框；账号、资料、自动化设置与对话框确认均用普通按钮 click 直接提交，保留 submit 兼容。对话框使用背景 inert 与 Tab 焦点循环，避免确认期间修改选中集合。回归脚本在无这两个 sandbox 权限的真实 Chromium 下逐按钮验证。
