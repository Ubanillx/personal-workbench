import type { Notification } from "../../shared/types/domain";
import type { Db, User } from "./db.server";
import { listNotifications } from "./notifications.server";
import { orderReminderNotifications } from "./order-tracking/reminders.server";

/**
 * 铃铛的完整未读列表 = 站内通知 + 跟单到期提醒。
 * 跟单提醒按需计算、不落库，因此不会进入 SSE 推送；铃铛每次重同步都会重新取一遍。
 */
export function notificationFeed(database: Db, user: User, unreadOnly: boolean): Notification[] {
  return [...orderReminderNotifications(user), ...listNotifications(database, user, unreadOnly, 100)];
}
