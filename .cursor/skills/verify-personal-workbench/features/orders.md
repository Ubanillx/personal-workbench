# 订单管理

跟单员手工录入订单并完成首个流程节点。

## Sub-features

`orders` 负责创建、查看、更新与重新加载。

## How to get to it (user POV)

「跟单推进」汇总表 `/orders` →「新建订单」，点击合同号进入详情。

## Driving it with Playwright

Preconditions: memberA 已登录，合同号 QA-ORDER-A 与验证工厂组合尚未使用。

- **执行** 在根目录运行 `npm run verify:workbench`，按上方用例 ID 查看报告。
- **操作** 填写客户合同号 QA-ORDER-A、货号 QA-ITEM-A、工厂「验证工厂」，点击「创建订单」，确认库中恰有一条。
- **核验** 从列表重新打开合同，勾选「审核SC」并确认，刷新仍为已选。

## Gotchas

详情通过 order 查询参数打开。应等待表格可交互后点击合同号。
