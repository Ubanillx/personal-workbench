# 样品管理

成员新建与订单对应的样品并推进到样节点。

## Sub-features

`samples` 检查创建、订单关联、节点保存。

## How to get to it (user POV)

「样品跟进」 `/samples` →「新建样品」，点击货号所在行。

## Driving it with Playwright

Preconditions: 订单 QA-ORDER-A 存在，货号 QA-ITEM-A，工厂为「验证工厂」。

- **执行** 在根目录运行 `npm run verify:workbench`，按上方用例 ID 查看报告。
- **操作** 以同一货号和工厂点击「创建样品」，确认库中只有一条，重新打开列表进入详情。
- **核验** 核对关联订单 QA-ORDER-A，勾选「样品」，确认后刷新，复选框应保持选中。

## Gotchas

自动关联要求非空工厂一致。缺少关联或节点时本项失败。
