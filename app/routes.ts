import { type RouteConfig, index, route } from "@react-router/dev/routes";
import { orderTrackingRoutes } from "./routes.orders";
import { orgRoutes } from "./routes.orgs";
import { peopleRoutes } from "./routes.people";
import { reportRoutes } from "./routes.reports";
import { sampleTrackingRoutes } from "./routes.samples";
import { taskRoutes } from "./routes.tasks";

/**
 * 资源路由（只有 loader/action、没有默认导出的组件）即 API 端点；
 * 带组件的路由即页面。每新增页面都要把路径加入 app/root.tsx 的 MIGRATED_PATHS。
 */
export default [
  // 页面
  index("routes/dashboard.tsx"),
  route("login", "routes/login.tsx"),
  route("access", "routes/access-redirect.ts"),
  route("register", "routes/register.tsx"),
  route("password", "routes/password.tsx"),
  route("join", "routes/join.tsx"),
  route("settings", "routes/settings.tsx"),
  route("logout", "routes/logout.ts"),
  route("tasks", "routes/tasks.tsx"),
  route("calendar", "routes/calendar.tsx"),
  route("todos", "routes/todos.tsx"),
  route("notes", "routes/notes.tsx"),
  // 企微导入已并入 /tasks（页头抽屉）；这条只是老链接的重定向，不是页面
  route("inbox", "routes/inbox-redirect.ts"),
  route("reports", "routes/reports.tsx"),
  route("files", "routes/files.tsx"),
  route("review", "routes/review.tsx"),

  // 健康检查
  route("api/ping", "routes/api.ping.ts"),
  route("api/health", "routes/api.health.ts"),

  // 认证（用户名 + 密码）与访问信息
  route("api/auth/login", "routes/api.auth.login.ts"),
  route("api/auth/register", "routes/api.auth.register.ts"),
  route("api/auth/password", "routes/api.auth.password.ts"),
  route("api/auth/logout", "routes/api.auth.logout.ts"),
  route("api/auth/me", "routes/api.auth.me.ts"),
  route("api/session/org", "routes/api.session.org.ts"),
  route("api/access-info", "routes/api.access-info.ts"),

  // 各域端点
  ...orgRoutes,
  ...taskRoutes,
  ...orderTrackingRoutes,
  ...sampleTrackingRoutes,
  ...peopleRoutes,
  ...reportRoutes,
] satisfies RouteConfig;
