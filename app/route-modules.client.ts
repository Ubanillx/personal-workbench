export const routeModules: Record<string, () => Promise<unknown>> = {
  "/": () => import("./routes/dashboard"),
  "/tasks": () => import("./routes/tasks"),
  "/orders": () => import("./routes/orders"),
  "/samples": () => import("./routes/samples"),
  "/calendar": () => import("./routes/calendar"),
  "/todos": () => import("./routes/todos"),
  "/notes": () => import("./routes/notes"),
  "/reports": () => import("./routes/reports"),
  "/settings": () => import("./routes/settings"),
  "/files": () => import("./routes/files"),
};
