-- 跟单到期提醒的已读状态。
-- 提醒本身是**按需计算**的（订单交期 / 节点截止日临近或已逾期），不落通知表；
-- 这张表只记录「谁把哪个提醒点掉了」，键由订单 + 类型 + 日期 + 节点组成，
-- 日期一变就是新提醒（旧键保留，随用户删除级联清理）。

CREATE TABLE IF NOT EXISTS order_reminder_reads (
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reminder_key TEXT NOT NULL,
  read_at      TEXT NOT NULL,
  PRIMARY KEY (user_id, reminder_key)
);
