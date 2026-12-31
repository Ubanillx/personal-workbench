import type React from "react";
import { routeModules } from "./route-modules.client";
import { useEffect, useMemo, useRef, useState } from "react";
import { Links, Meta, Outlet, Scripts, ScrollRestoration, useLoaderData, useLocation, useNavigation, useNavigate } from "react-router";
import {
  App as AntdApp,
  Avatar,
  Button,
  ConfigProvider,
  Dropdown,
  Layout as AntdLayout,
  Menu,
  Space,
  Tag,
  Typography,
  type MenuProps,
  type ThemeConfig,
} from "antd";
import zhCN from "antd/locale/zh_CN";
import { createCache, extractStyle, StyleProvider } from "@ant-design/cssinjs";
import {
  CalendarOutlined,
  CheckSquareOutlined,
  DashboardOutlined,
  EditOutlined,
  FileTextOutlined,
  FolderOpenOutlined,
  LogoutOutlined,
  MenuOutlined,
  ProfileOutlined,
  SettingOutlined,
  TagsOutlined,
  UnorderedListOutlined,
} from "@ant-design/icons";
import dayjs from "dayjs";
import "dayjs/locale/zh-cn";
import type { Notification } from "../shared/types/domain";
import { BrandLogo, brandLogoUrl } from "./components/brand-logo";
import { NotificationBell } from "./components/notification-bell";
import { OrgSwitcher, type OrgOption } from "./components/org-switcher";
import { db } from "./lib/db.server";
import { listMemberships } from "./lib/memberships.server";
import { notificationFeed } from "./lib/notification-feed.server";
import { currentUser } from "./lib/ui.server";
import "./styles/layout.css";
// 表格排版基线的兜底层（裁剪 / 收缩）：`dataTable()` 的配套样式，全站所有表格共用
import "./styles/table-layout.css";

dayjs.locale("zh-cn");

/**
 * 主题基线（阿里蓝）：主色 #1677ff，页面底色 #fcfcfd（接近纯白、只带一丝灰），
 * 其余按 Ant Design v6 的设计语言取值——控件高 36px（小型控件 32px）、基础圆角 6px、
 * 浮层（卡片/弹窗）圆角 8px、表格表头 #f7f8fa，一律通过 Design Token 表达，
 * 不覆盖 antd 内部类名（见 docs/harness/CODE_STYLE.md §10.5）。
 */
const workbenchTheme: ThemeConfig = {
  token: {
    colorPrimary: "#1677ff",
    colorPrimaryHover: "#4096ff",
    colorPrimaryActive: "#0958d9",
    colorPrimaryText: "#0958d9",
    colorPrimaryTextHover: "#4096ff",
    colorPrimaryTextActive: "#003eb3",
    colorPrimaryBg: "#e6f4ff",
    colorPrimaryBgHover: "#bae0ff",
    colorPrimaryBorder: "#91caff",
    colorPrimaryBorderHover: "#69b1ff",
    colorInfo: "#1677ff",
    colorInfoBg: "#e6f4ff",
    colorInfoBorder: "#91caff",
    colorInfoText: "#0958d9",
    colorLink: "#1677ff",
    colorLinkHover: "#4096ff",
    colorLinkActive: "#0958d9",
    colorText: "#1f2329",
    colorTextHeading: "#1f2329",
    colorTextSecondary: "#4e5969",
    colorTextTertiary: "#86909c",
    colorTextQuaternary: "#c9cdd4",
    colorTextLabel: "#4e5969",
    colorTextDescription: "#4e5969",
    colorTextPlaceholder: "#86909c",
    colorTextDisabled: "#c9cdd4",
    colorBgLayout: "#fcfcfd",
    colorBgContainer: "#ffffff",
    colorBgElevated: "#ffffff",
    colorBgContainerDisabled: "#f7f8fa",
    colorBorder: "#e9ebef",
    colorBorderSecondary: "#f2f3f5",
    colorSplit: "#f7f8fa",
    colorFillContent: "#f7f8fa",
    colorFillContentHover: "#f0f2f5",
    colorFillAlter: "#f8f9fb",
    colorFillSecondary: "#f7f8fa",
    colorFillTertiary: "#f8f9fb",
    colorFillQuaternary: "#fcfcfd",
    borderRadius: 6,
    borderRadiusLG: 8,
    // 大屏工作台采用略宽松的点击基线，避免按钮和表单控件显得过小。
    fontSize: 15,
    controlHeight: 36,
    controlHeightSM: 32,
    controlHeightLG: 40,
  },
  components: {
    Layout: { headerBg: "#ffffff", siderBg: "#ffffff", bodyBg: "#fcfcfd", headerHeight: 60, headerPadding: "0 20px" },
    Menu: {
      itemBg: "transparent",
      itemSelectedBg: "#e8f3ff",
      itemSelectedColor: "#1677ff",
      itemBorderRadius: 6,
      itemMarginInline: 8,
      itemHeight: 44,
    },
    Table: {
      headerBg: "#f7f8fa",
      headerColor: "#1f2329",
      headerSplitColor: "#e9ebef",
      borderColor: "#eff1f4",
      rowHoverBg: "#f7f9fc",
      cellPaddingBlock: 12,
      cellPaddingInline: 16,
    },
    Card: { headerFontSize: 15 },
    Modal: { titleFontSize: 16 },
  },
};

type NavItem = { to: string; label: string; icon: React.ReactNode; roles: Array<"admin" | "manager" | "member"> };

const NAV: NavItem[] = [
  { to: "/", label: "每日概览", icon: <DashboardOutlined />, roles: ["admin", "manager", "member"] },
  // 「任务进展」页内含企微导入（页头抽屉），因此不再单独列出企微收件箱这一页
  { to: "/tasks", label: "任务进展", icon: <CheckSquareOutlined />, roles: ["admin", "manager", "member"] },
  { to: "/orders", label: "跟单推进", icon: <ProfileOutlined />, roles: ["admin", "manager", "member"] },
  { to: "/samples", label: "样品跟进", icon: <TagsOutlined />, roles: ["admin", "manager", "member"] },
  { to: "/calendar", label: "日历", icon: <CalendarOutlined />, roles: ["admin", "manager", "member"] },
  { to: "/todos", label: "待办清单", icon: <UnorderedListOutlined />, roles: ["admin", "manager", "member"] },
  { to: "/notes", label: "随手记", icon: <EditOutlined />, roles: ["admin", "manager", "member"] },
  { to: "/reports", label: "周报/总结", icon: <FileTextOutlined />, roles: ["admin", "manager", "member"] },
  { to: "/settings", label: "设置", icon: <SettingOutlined />, roles: ["admin", "manager"] },
  { to: "/files", label: "重要文件", icon: <FolderOpenOutlined />, roles: ["admin", "manager"] },
];

/** 已实现的路径；未实现的路径不出现在导航里，避免点了 404 */
const MIGRATED_PATHS = new Set([
  "/",
  "/join",
  "/settings",
  "/tasks",
  "/orders",
  "/samples",
  "/calendar",
  "/todos",
  "/notes",
  "/reports",
  "/files",
  "/review",
]);

const ROLE_LABEL = { admin: "管理员", manager: "组织管理者", member: "普通用户" } as const;
const ROLE_COLOR: Record<"admin" | "manager" | "member", string> = { admin: "blue", manager: "green", member: "default" };

type SessionUser = {
  id: string;
  username: string;
  email: string;
  name: string;
  role: "admin" | "manager" | "member";
  orgId: string | null;
  orgName: string | null;
  isActive: boolean;
  mustChangePassword: boolean;
};

export async function loader({ request }: { request: Request }) {
  const user = currentUser(request);
  if (!user) return { user: null, notifications: [] as Notification[], memberships: [] as OrgOption[] };
  const unread = notificationFeed(db(), user, true);
  // 顶部切换器只列「当前有效」的成员关系：未结束且组织未归档
  const memberships: OrgOption[] =
    user.role === "admin"
      ? []
      : listMemberships(user.id)
          .filter((row) => row.endedAt === null && row.orgStatus === "active")
          .map((row) => ({
            orgId: row.orgId,
            orgName: row.orgName,
            role: row.role === "manager" ? "manager" : row.isProduct ? "product" : row.role,
            isProduct: Boolean(row.isProduct),
          }));
  return { user: user as SessionUser, notifications: unread, memberships };
}

export function Layout({ children }: { children: React.ReactNode }) {
  const [cache] = useState(createCache);
  return (
    <html lang="zh-CN">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="theme-color" content="#fcfcfd" />
        <link rel="icon" type="image/png" href={brandLogoUrl} />
        <link rel="apple-touch-icon" href={brandLogoUrl} />
        <title>个人工作台</title>
        <Meta />
        <Links />
      </head>
      <body>
        <StyleProvider cache={cache}>
          {children}
          <InitialStyles cache={cache} />
        </StyleProvider>
        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
}

// 在页面组件注册样式后提取本次请求的 CSS。React 19 通过 href 和 precedence 将其提前到 head。
function InitialStyles({ cache }: { cache: ReturnType<typeof createCache> }) {
  if (!import.meta.env.SSR) return null;
  return (
    <style href="antd-initial" precedence="antd">
      {extractStyle(cache, { plain: true })}
    </style>
  );
}

export default function Root() {
  const { user, notifications, memberships } = useLoaderData<typeof loader>();
  // 未入组的普通账号只能待在 /join（或强制改密 /password），用全屏页而不是带侧栏的工作台壳
  const inWorkbench = Boolean(user && (user.role === "admin" || user.orgId));
  return (
    <ConfigProvider locale={zhCN} theme={workbenchTheme} componentSize="medium">
      <AntdApp>
        <RouteProgress />
        {inWorkbench && user ? <AuthenticatedShell user={user} notifications={notifications} memberships={memberships} /> : <Outlet />}
      </AntdApp>
    </ConfigProvider>
  );
}

/** 全局路由加载进度条：点击侧栏/跳转后在顶部给出即时反馈（数据慢时不至于“点了没反应”） */
function RouteProgress(): React.ReactElement {
  const navigation = useNavigation();
  return <div className={`route-progress${navigation.state !== "idle" ? " is-active" : ""}`} aria-hidden="true" />;
}

function AuthenticatedShell({
  user,
  notifications,
  memberships,
}: {
  user: SessionUser;
  notifications: Notification[];
  memberships: OrgOption[];
}): React.ReactElement {
  const location = useLocation();
  const navigate = useNavigate();
  const [mobile, setMobile] = useState(false);
  const [collapsed, setCollapsed] = useState(false);

  const navigation = useNavigation();
  const target = navigation.location?.pathname;
  const pending = target && target !== location.pathname ? target : null;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancel = () => {
    if (timer.current) clearTimeout(timer.current);
  };
  useEffect(() => cancel, []);
  const items = useMemo<NonNullable<MenuProps["items"]>>(
    () =>
      NAV.filter((item) => item.roles.includes(user.role) && MIGRATED_PATHS.has(item.to)).map((item) => ({
        key: item.to,
        icon: item.icon,
        label: item.label,
        onMouseEnter: () => {
          cancel();
          const load = routeModules[item.to];
          if (load && item.to !== location.pathname) timer.current = setTimeout(() => void load().catch(() => undefined), 150);
        },
        onMouseLeave: cancel,
      })),
    [user.role, location.pathname],
  );
  const selected = pending ?? location.pathname;

  return (
    <AntdLayout className="app-shell">
      <AntdLayout.Sider
        theme="light"
        width={228}
        className={mobile && !collapsed ? "app-sider is-open" : "app-sider"}
        breakpoint="lg"
        collapsedWidth={0}
        collapsed={collapsed}
        trigger={null}
        onBreakpoint={(broken) => {
          setMobile(broken);
          setCollapsed(broken);
        }}
      >
        <div className="brand">
          <BrandLogo height={28} />
          <div className="brand-copy">
            <Typography.Text strong>个人工作台</Typography.Text>
          </div>
        </div>
        <Menu
          mode="inline"
          items={items}
          selectedKeys={[selected]}
          onClick={({ key }) => {
            cancel();
            if (key !== location.pathname || location.search || pending) navigate(key);
            if (mobile) setCollapsed(true);
          }}
          className="app-menu"
        />
      </AntdLayout.Sider>
      <AntdLayout className="app-body">
        <AntdLayout.Header className="app-header">
          <Space size="middle" align="center">
            {mobile ? (
              <Button
                color="default"
                variant="text"
                icon={<MenuOutlined />}
                aria-label={collapsed ? "展开导航" : "收起导航"}
                aria-expanded={!collapsed}
                onClick={() => setCollapsed(!collapsed)}
              />
            ) : null}
          </Space>
          <Space size="small" align="center" className="header-actions">
            <OrgSwitcher memberships={memberships} activeOrgId={user.orgId} isAdmin={user.role === "admin"} />
            <NotificationBell initial={notifications} />
            <Dropdown
              trigger={["click"]}
              menu={{
                items: [
                  { key: "password", label: "修改密码", onClick: () => navigate("/password") },
                  { key: "join", label: "组织与申请", onClick: () => navigate("/join") },
                ],
              }}
            >
              <Button color="default" variant="text" aria-label="账号菜单">
                <Avatar size="small" className="brand-avatar">
                  {user.name.slice(0, 1)}
                </Avatar>
                <span className="account-name">{user.name}</span>
              </Button>
            </Dropdown>
            <span className="account-details">
              <Tag color={ROLE_COLOR[user.role]}>
                {memberships.some((m) => m.orgId === user.orgId && m.isProduct)
                  ? user.role === "manager"
                    ? "组织管理者兼产品员"
                    : "产品员"
                  : ROLE_LABEL[user.role]}
              </Tag>
            </span>
            <form method="post" action="/logout">
              <Button color="default" variant="text" icon={<LogoutOutlined />} htmlType="submit">
                退出
              </Button>
            </form>
          </Space>
        </AntdLayout.Header>
        <AntdLayout.Content className="app-content" aria-busy={Boolean(pending)}>
          {pending && (
            <div key={pending} className="route-placeholder" role="status" aria-label="正在加载页面">
              <span />
              <span />
              <span />
              <span />
              <span />
            </div>
          )}
          <Outlet />
        </AntdLayout.Content>
      </AntdLayout>
    </AntdLayout>
  );
}
