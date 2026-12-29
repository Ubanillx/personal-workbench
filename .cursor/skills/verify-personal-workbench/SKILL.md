---
name: verify-personal-workbench
description: 个人工作台开发完成、修复回归或交付前，用 Playwright 操作真实 Web 页面验证登录、角色权限、订单、样品、导入、筛选与 Excel 导出，记录结果、异常和证据。
---

# 个人工作台浏览器验证

## Launch

从仓库根目录运行。Windows 使用 Node 22.22.2、已安装的 Chrome 和项目开发依赖。首次检出用 `npm ci`。先读 [验证地图](features/README.md)。

```powershell
npm run verify:workbench
```

本命令创建临时 SQLite 库、迁移和契约测试账号，复制当前工作区构建输入，在临时目录执行 `npm run build` 和 `npm run serve`，绑定随机回环端口。使用临时上传目录、本地假 WebDAV 和每例独立浏览器上下文。每轮都有独立构建、数据和报告目录。完成或失败时自动清理。

## Doctor

启动后自动执行只读 doctor。核对启动日志端口、该构建独有的静态标记、`/api/ping` 的应用名和数据库 ready、登录页标题。随后通过表单登录并只读查询 `/api/auth/me`，比对账号和角色。仅在这些检查成功后操作业务页面。异常时先看报告中的 launch、doctor 和登录记录，修正环境后重新运行同一命令。

## Drive

按 [七项功能地图](features/README.md) 执行全套。用 `npm run verify:workbench -- --headed` 观察操作。页面真实提交表单、勾选节点、上传下载文件。只读接口与数据库用于复核。保留项目正常的认证、权限与导入逻辑，仅 WebDAV 外部边界使用仓库假服务。

## Evidence

终端打印 `data/verification/<时间戳和随机后缀>/report.md`。查看 results.json 中的用例 ID、耗时、状态和异常栈，actions.log 记录操作、请求状态、文件名和核对结果。用对应 PNG 和 ARIA 快照核对操作及后续状态，登录页只留遮挡密码的截图。检查 build.log、server.log 及下载的模板、上传样本、导出文件。核验写入时同时查刷新后的页面和保存状态。失败应保留现场，缺少前置数据算失败。汇报本轮路径、通过数、异常和未执行项。仅完整 13 项业务用例与启动、体检、清理均通过且退出码 0 时报告全套通过。

## Cleanup

脚本 finally 关闭浏览器、本轮服务进程树和假 WebDAV，移除本轮临时目录。确认 cleanup 通过并重新打开报告和附件。异常中断时用 actions.log 中的运行路径和端口核对进程归属，只处理本轮启动的进程和夹具，保留证据。禁止按进程名批量结束。

## Helpers

`npm run verify:workbench` 调用 `node --import tsx tools/verify-workbench/run.ts`。journeys.ts 维护操作和断言，report.ts 记录证据。需要 Edge 时在 PowerShell 设置 `$env:WORKBENCH_BROWSER="msedge"` 后运行同一命令。入口或断言变动时用 `/maintain-verification-skill` 更新地图并重跑。
