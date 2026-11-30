-- 业务主键与解析端统一：工厂合同号为空字符串时必须回退到工厂名。
-- 解析端用 `factoryContractNo || factory`，而库里的工厂合同号是非 NULL 的空字符串，
-- 旧的 COALESCE 不会跳过空串，导致「工厂合同号可不填」时重复导入撞唯一索引、同合同多工厂也建不出来。
-- 不能修改已应用的 025，这里重建唯一索引。

DROP INDEX IF EXISTS idx_sales_orders_business_key;

CREATE UNIQUE INDEX IF NOT EXISTS idx_sales_orders_business_key
  ON sales_orders (org_id, customer_contract_no, COALESCE(NULLIF(factory_contract_no, ''), factory, ''));
