-- 样品节点「样品是否到位」改名为「样品」（code 不变，仍作为 QA 到样基准）。
UPDATE sample_nodes SET node_name = '样品' WHERE node_code = 'sample_arrived';
