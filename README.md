# AI Coding 福利管理台

这是 magpie **page 插件**，不是 provider。它提供一个统一管理页面，集中管理 AI Coding 福利站点、账号、签到、额度与执行记录。

## 功能
- 14 个站点注册表：AnyRouter、OmniAI、星驰、ChatFlows、AgentRouter、轻享、KeyRuo、AI 福利站、Jarvis、CodeBuddy、MiniMax、ZCode、CodeArts、StepCode。
- 本地 UI 服务：保存账号（凭据只在本地 `aicoding-console.json`，API 返回时不暴露 secret）。
- 一键签到：逐账号调用站点签到端点，分类 success / already / login_required / verification_required / quota_exhausted / network_error 等。
- 刷新额度：从站点 `/user/info`、`/auth/me` 等端点读取余额。
- 执行记录：最近 300 条落在本地状态文件，UI 只显示最近 40 条。
- 安全：仅监听 127.0.0.1；Host/Origin 校验；每次启动随机 page key；拒绝 localhost/私有地址作为上游端点。

## 开发
```powershell
& $node --test tests/*.test.mjs
& $node scripts/check.mjs
```

## 说明
初版错误做成了 `aicoding-benefits` provider 插件；本仓库是修正后的独立 page 管理台。旧 provider 包可作为协议/工具来源，不再作为最终产品。
