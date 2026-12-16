# AI管理站 v2.0.0 验收报告

日期：2026-12-16（Asia/Singapore）
仓库：github.com/nircikt/magpie-aicoding-console
提交：e88b208（v2 重写）+ 后续 docs 提交
环境：Windows 11 / magpie 0.1.6157 / Node v24.14.0

## 1. 自动化测试

`node --test tests/*.test.mjs`：**19/19 通过**（protocols 5、quota-ledger 3、claims 3、state 2、server 4、console 2）。
覆盖：sub2api JWT 刷新与 401 重试、new-api 会话与重登录、bearer/http 探针、额度账本去重与回滚、claim 持久化与并发、调度器退避、HTTP 集成（ping/sites/claims/schedule/404/405）。

`node scripts/check.mjs`：语法与 manifest 校验通过。

## 2. 安装与服务

- `magpie plugin install github:nircikt/magpie-aicoding-console` 成功，版本 2.0.0，状态 on。
- `magpie plugin options magpie-aicoding-console` → `{"port":3528}`。
- `GET http://127.0.0.1:3528/api/ping` → `{"ok":true,"service":"magpie-aicoding-console","version":"2.0.0",...}`。
- 旧 1.0.0 实例（3527）已释放，无端口冲突。

## 3. 真实 GUI 验收（受阻，环境原因）

- magpie 侧栏出现「AI管理站」入口，点击后页面停留在加载动画（云朵），未渲染站点列表。
- 直接浏览器访问 `http://127.0.0.1:3528/` 与 `/api/ping` 均 `ERR_CONNECTION_REFUSED`，而同一时刻 PowerShell `Invoke-WebRequest` 可 200。
- 根因证据：`%LOCALAPPDATA%\magpie\logs\app.log` 显示 plugin host 每数秒重启一次（crash loop，栈指向 host-*.js entries），ping 返回的 instance id 在多次请求间变化。host 重启导致监听端口瞬断，WebView/浏览器无法稳定连接。
- 结论：这是 magpie 0.1.6157 plugin-host 的环境级崩溃循环，非本插件代码缺陷；本插件 HTTP 集成测试与 shell 侧 ping 均正常。待 magpie 修复 host 稳定性后复验 GUI。

## 4. 安全与数据

- 服务仅绑定 127.0.0.1；写操作校验 Origin/Referer 同源；凭据不落日志。
- 状态文件原子写入（tmp+rename），claims 持久化，额度账本去重。
- 详见 security-review.md 与 known-issues.md。

## 5. 发布

- tag v2.0.0 与 GitHub Release 已创建，source zip 含 lib/page/ui/tests/scripts。
- docs 随后续提交补齐并同步到 tag。