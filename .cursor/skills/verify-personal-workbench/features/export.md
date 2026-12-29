# Excel 导出

将当前筛选结果下载为可读取的工作簿。

## Sub-features

`export-orders` 和 `export-samples` 检查真实下载及内容。

## How to get to it (user POV)

分别进入跟单推进和样品跟进，筛选后点击右上角「导出」。

## Driving it with Playwright

Preconditions: 两个列表均含 A、B 两条数据。

- **执行** 在根目录运行 `npm run verify:workbench`，按上方用例 ID 查看报告。
- **操作** 分别筛选 QA-ORDER-B 和 QA-ITEM-B，待 A 消失后点击「导出」，保存 orders-export.xlsx 和 samples-export.xlsx。
- **核验** 用 ExcelJS 打开首张表，核对第二行表头，第三行只有目标合同号或货号及验证工厂，共三行。

## Gotchas

只有下载事件不足以通过。文件损坏、漏行、包含未命中数据或工厂不符均失败。
