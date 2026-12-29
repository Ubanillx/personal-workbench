import { type RouteConfig, route } from "@react-router/dev/routes";

/** 产品部样品跟进：页面 /samples + 导入 / 导出 / 模板 / 列表端点 */
export const sampleTrackingRoutes = [
  route("samples", "routes/samples.tsx"),
  route("api/samples", "routes/api.samples.ts"),
  route("api/samples/import", "routes/api.samples.import.ts"),
  route("api/samples/export", "routes/api.samples.export.ts"),
  route("api/samples/template", "routes/api.samples.template.ts"),
  route("api/samples/image", "routes/api.samples.image.ts"),
  route("api/samples/image/:sampleId/:file", "routes/api.samples.image.$sampleId.$file.ts"),
] satisfies RouteConfig;
