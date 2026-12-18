# 本轮验收：全部按钮自检

- 范围：AI管理站全部静态/动态交互；不改真实账号，不触发真实签到。
- 完成条件：真实浏览器隔离 fixture 逐按钮通过；无 allow-modals/allow-forms 的 iframe 仍可确认/取消/输入/保存；失败路径有反馈；全量单测/静态门/服务冒烟通过。

| 段 | 产物 | 验收 |
|---|---|---|
| 1 | 复现及覆盖清单 | sandbox 原生 prompt=null、confirm=false、form submit 不触发 |
| 2 | scripts/test-ui-buttons.py | 52/52 PASS，真实 Chromium，exit=0 |
| 3 | UI 修复与回归 | 179 单测、243 检查、24 冒烟全绿；click 提交、导出单次、错误保留输入 |
| 4 | 装机及清理 | 3528 返回最终 HTML/JS；真实编辑/删除取消验证；临时服务/浏览器已清理 |

## 证据
- Chromium sandbox allow-scripts+allow-same-origin：原生模态与表单提交被静默拒绝。
- 页面内对话框支持确认、取消、Escape、遮罩、空值校验、inert 与 Tab 焦点循环。
- 最终真实页面：编辑打开；三个保存按钮 type=button；删除确认框可见且背景 inert；取消后 5 个真实账号不变。
- 契约门 --offline exit=0，magpie 0.1.6649。