# 筛选

用关键词找到目标、查看空结果、恢复全部记录。

## Sub-features

`filter-orders` 和 `filter-samples` 验证两个列表的关键词筛选。

## How to get to it (user POV)

跟单推进的「合同号 / PO / 货号 / 客户」和样品跟进的「货号 / 设计师 / 工厂 / 跟进人」。

## Driving it with Playwright

Preconditions: 每页均有手建的 A 和导入的 B。

- **执行** 在根目录运行 `npm run verify:workbench`，按上方用例 ID 查看报告。
- **操作** 分别搜索 QA-ORDER-B、QA-ITEM-B 并按 Enter，地址栏 q 与关键词一致，仅 B 可见。
- **核验** 搜索 QA-NONE 应为空且禁用导出。清空后按 Enter，A、B 都恢复。

## Gotchas

两条数据必须预先可见。前置导入失败时记录缺失的业务键。
