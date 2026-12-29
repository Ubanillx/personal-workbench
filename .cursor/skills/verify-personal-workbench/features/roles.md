# 角色权限

用不同账号查看同一份订单列表。

## Sub-features

`roles-admin`、`roles-managerA`、`roles-memberA2`、`roles-memberB` 分别验证全局、本组管理、同组成员和跨组成员。

## How to get to it (user POV)

分别登录并进入「跟单推进」的汇总表。

## Driving it with Playwright

Preconditions: memberA 已建 QA-ORDER-A，尚未导入订单 B，其他成员未获协作授权。

- **执行** 在根目录运行 `npm run verify:workbench`，按上方用例 ID 查看报告。
- **操作** 管理员及 A 组管理者应能找到唯一合同 QA-ORDER-A。
- **核验** 同组另一成员和 B 组成员应看到空列表，四个账号的列表接口与页面一致。

## Gotchas

每个账号使用新浏览器上下文。先检查订单确实已写入，避免空库造成误判。
