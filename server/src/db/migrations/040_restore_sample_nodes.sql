-- 恢复「高清图」「安装图」两个样品节点（高清图改为路径/链接输入字段），并按目录顺序统一重新编号。
-- 「报价资料是否提供」保持移除，不恢复。

INSERT INTO sample_nodes(id, sample_id, node_code, node_name, seq, status, source_kind, updated_at)
SELECT lower(hex(randomblob(16))), s.id, 'hd_photos', '高清图', 5, 'pending', 'mark', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM sample_products s
 WHERE NOT EXISTS (SELECT 1 FROM sample_nodes n WHERE n.sample_id = s.id AND n.node_code = 'hd_photos');

INSERT INTO sample_nodes(id, sample_id, node_code, node_name, seq, status, source_kind, updated_at)
SELECT lower(hex(randomblob(16))), s.id, 'install_drawing', '安装图', 8, 'pending', 'mark', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM sample_products s
 WHERE NOT EXISTS (SELECT 1 FROM sample_nodes n WHERE n.sample_id = s.id AND n.node_code = 'install_drawing');

UPDATE sample_nodes
   SET seq = CASE node_code
     WHEN 'sample_arrived' THEN 1
     WHEN 'unpack' THEN 2
     WHEN 'inspect' THEN 3
     WHEN 'star_entry' THEN 4
     WHEN 'hd_photos' THEN 5
     WHEN 'outdoor_photos' THEN 6
     WHEN 'qa' THEN 7
     WHEN 'install_drawing' THEN 8
     WHEN 'promotion' THEN 9
     WHEN 'packaging_check' THEN 10
     WHEN 'line_inspection' THEN 11
     ELSE seq
   END
 WHERE node_code IN (
   'sample_arrived', 'unpack', 'inspect', 'star_entry', 'hd_photos',
   'outdoor_photos', 'qa', 'install_drawing', 'promotion', 'packaging_check', 'line_inspection'
 );
