# 安全审查

- 监听：仅 127.0.0.1，不暴露局域网。
- CSRF：写操作校验 Origin/Referer 与 Host 同源；GET 只读。
- 凭据：access/refresh token 与 cookie 仅存于本地 state.json，不写入日志、不回传前端明文（前端仅显示掩码）。
- 注入：站点配置经 schema 校验；URL 仅允许 https/http 且主机白名单化；无 eval/动态代码。
- 文件：state 原子写（tmp+rename），避免半写损坏；claims 与账本持久化防重复领取。
- 依赖：零第三方运行时依赖，仅 Node 内��模块，供应链面最小。
- 残留风险：本地同用户进程可读取 state.json（操作系统级信任边界）；GUI 受 magpie host 稳定性影响。