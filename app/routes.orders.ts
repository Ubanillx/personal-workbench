import { type RouteConfig, layout, route } from "@react-router/dev/routes";

/** 销售跟单进度：页面 /orders + 导入 / 导出 / 列表三个资源端点 */
export const orderTrackingRoutes = [
  layout("routes/order-detail.tsx", [route("orders", "routes/orders.tsx")]),
  route("api/orders", "routes/api.orders.ts"),
  route("api/orders/import", "routes/api.orders.import.ts"),
  route("api/orders/export", "routes/api.orders.export.ts"),
  route("api/orders/template", "routes/api.orders.template.ts"),
  route("api/orders/receivers", "routes/api.orders.receivers.ts"),
  route("api/orders/collaboration-requests", "routes/api.orders.collaboration-requests.ts"),
] satisfies RouteConfig;
