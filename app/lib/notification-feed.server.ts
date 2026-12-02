import type { Notification } from "../../shared/types/domain";
import type { Db, User } from "./db.server";
import { listNotifications } from "./notifications.server";
import { orderReminderNotifications } from "./order-tracking/reminders.server";

/** 推送落库的到期提醒：实时弹窗照常，但铃铛列表以按需计算的提醒为准，避免同一条出现两次 */
const PUSHED_REMINDER_TYPES = new Set(["order_due", "order_overdue"]);

/**
 * 铃铛的完整未读列表 = 站内通知 + 跟单到期提醒。
 * 跟单提醒按需计算、不落库；开启推送的节点会额外写一条通知用于实时弹窗与桌面通知，
 * 列表里过滤掉这类落库记录，保持「一条提醒一个条目」。
 */
export function notificationFeed(database: Db, user: User, unreadOnly: boolean): Notification[] {
  const stored = listNotifications(database, user, unreadOnly, 100).filter((item) => !PUSHED_REMINDER_TYPES.has(item.eventType));
  return [...orderReminderNotifications(user), ...stored];
}
