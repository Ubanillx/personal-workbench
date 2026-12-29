# 数据导入

使用页面下载的模板分别导入一条样品和一条订单。

## Sub-features

`import-samples` 和 `import-orders` 分别覆盖下载、上传、预检、确认和落库。

## How to get to it (user POV)

「样品跟进」→「导入样品表」，「跟单推进」→「导入跟单表」。

## Driving it with Playwright

Preconditions: 两份模板可下载，QA-ITEM-B 和 QA-ORDER-B 尚未创建。

- **执行** 在根目录运行 `npm run verify:workbench`，按上方用例 ID 查看报告。
- **操作** 按第二行表头填第三行，样品使用 QA-ITEM-B 和验证工厂，订单增加合同号 QA-ORDER-B。上传后显示「可导入 1」，数据库中该键有 0 条。
- **核验** 点击「确认导入」，核对成功 1 行、失败 0 行，重开列表和只读查库均有对应记录。

## Gotchas

先导入样品以供订单关联。保留两份模板及实际上传文件，缺列按失败记录。
