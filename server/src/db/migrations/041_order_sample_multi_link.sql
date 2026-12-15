-- 同组织内按货号 + 工厂区分样品；一张跟单通过 sample_order_links 关联多个样品。
DROP INDEX IF EXISTS idx_sample_products_item;
CREATE UNIQUE INDEX idx_sample_products_item ON sample_products(org_id, item_no, factory);
CREATE INDEX idx_sample_products_match ON sample_products(item_no, factory);
CREATE INDEX idx_sales_orders_sample_match ON sales_orders(item_no, factory);

-- 重建自动关联，人工选定的关联不受影响。缺少工厂时不猜测关联。
DELETE FROM sample_order_links WHERE source='item_no';
INSERT OR IGNORE INTO sample_order_links(sample_id, order_id, source, matched_at)
SELECT s.id, o.id, 'item_no', strftime('%Y-%m-%dT%H:%M:%fZ','now')
FROM sample_products s
JOIN organizations org ON org.id=s.org_id AND org.status='active'
JOIN sales_orders o ON o.item_no=s.item_no AND trim(o.factory)=trim(s.factory)
WHERE trim(s.item_no)<>'' AND trim(s.factory)<>'';

-- 产品部挂载位退役，保留历史节点和审计记录，不再启用或生成。
UPDATE order_nodes SET is_mounted=0 WHERE department='product';
