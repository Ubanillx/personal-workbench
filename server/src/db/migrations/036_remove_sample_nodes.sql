-- 样品跟进流程精简：移除「报价资料是否提供」「高清图是否完成」「安装图是否完成」三个节点。
-- 代码目录（app/lib/sample-tracking/catalog.ts）已同步删除；这里清理已存在的节点与审计记录。

DELETE FROM sample_node_events WHERE node_code IN ('quote_docs', 'hd_photos', 'install_drawing');

DELETE FROM sample_nodes WHERE node_code IN ('quote_docs', 'hd_photos', 'install_drawing');
