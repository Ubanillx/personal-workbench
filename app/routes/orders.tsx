import type React from "react";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useFetcher, useLoaderData, useNavigation, useRevalidator, useSearchParams } from "react-router";
import {
  Alert,
  App as AntdApp,
  Button,
  Card,
  Checkbox,
  DatePicker,
  Descriptions,
  Drawer,
  Dropdown,
  Empty,
  Flex,
  Form,
  Input,
  Progress,
  Segmented,
  Select,
  Space,
  Spin,
  Table,
  Tag,
  Tooltip,
  Typography,
} from "antd";
import type { TableColumnsType } from "antd";
import {
  ArrowLeftOutlined,
  CheckCircleFilled,
  DownloadOutlined,
  FileExcelOutlined,
  MoreOutlined,
  PlusOutlined,
  ReloadOutlined,
  TeamOutlined,
} from "@ant-design/icons";
import dayjs, { type Dayjs } from "dayjs";
import { dataTable } from "../components/table-layout";
import { useServerTable } from "../components/crud-hooks";
import { PageHeader } from "../components/page-header";
import { FormDrawer } from "../components/crud-drawer";
const OrderTrackingImportDrawer = lazy(async () => ({
  default: (await import("../components/order-tracking-import-drawer")).OrderTrackingImportDrawer,
}));
import { fail, ok } from "../lib/http.server";
import { readPayload } from "../lib/form.server";
import { listOrganizations } from "../lib/organization.server";
import { ORDER_NODE_CATALOG } from "../lib/order-tracking/catalog";
import { createOrderManually } from "../lib/order-tracking/import.server";
import { isLeadershipUser, organizationKind } from "../lib/order-tracking/access.server";
import { listCollaborationRequests, type CollaborationRequestRow } from "../lib/order-tracking/collaboration-requests.server";
import { listOrgReceivers } from "../lib/order-tracking/receivers.server";
import { orderCollaborationSettingsView } from "../lib/order-tracking/settings.server";
import {
  deleteOrder,
  getOrder,
  listOrders,
  orderFacetsFor,
  ordersPage,
  toSummaryRow,
  updateOrderNode,
  type OrderAssigneeOption,
  type OrderEventRow,
  type OrderFilters,
  type OrderMember,
  type OrderNodeRow,
  type OrderRow,
  type OrderSummaryRow,
} from "../lib/order-tracking/store.server";
import type { Paged } from "../lib/paging";
import { pagingOf } from "../lib/paging";
import {
  linkSampleToOrder,
  orderSampleProgress,
  sampleLinkCandidates,
  type OrderSampleProgress,
  type SampleLinkCandidate,
} from "../lib/sample-tracking/store.server";
import { requireUserOrRedirect } from "../lib/ui.server";

type View = "summary" | "board" | "stuck";
type Dimension = "order" | "customer" | "factory" | "salesperson" | "tracker" | "month";

const DIMENSIONS: Array<{ value: Dimension; label: string }> = [
  { value: "order", label: "按订单" },
  { value: "customer", label: "按客户" },
  { value: "factory", label: "按工厂" },
  { value: "salesperson", label: "按销售员" },
  { value: "tracker", label: "按跟单员" },
  { value: "month", label: "按交货期月份" },
];

type CreateOrderValues = {
  orgId?: string;
  customerContractNo: string;
  poNo?: string;
  salespersonName?: string;
  customerName?: string;
  itemNo?: string;
  paymentTerms?: string;
  factory?: string;
  factoryContractNo?: string;
  factoryContractDue?: Dayjs;
  customerContractEtd?: Dayjs;
  specialOps?: string;
};

type OrderActionData = {
  ok: boolean;
  data?: { id?: string; contract?: string; sampleId?: string; itemNo?: string; deleted?: boolean };
  error?: { message?: string };
};

/** 看板/卡点视图不使用摘要分页，但仍返回同形状的空页供页面类型统一 */
const EMPTY_ORDER_PAGE: Paged<OrderSummaryRow> = {
  rows: [],
  total: 0,
  page: 1,
  size: 20,
  sort: { key: "factoryDue", direction: "asc" },
};

const MEMBER_ROLE_LABEL: Record<OrderMember["role"], string> = {
  owner_tracker: "跟单员",
  owner_manager: "所属组织管理者",
  collaborator_manager: "协作部门管理者",
  receiver: "协作接收人",
};

const EVENT_LABEL: Record<string, string> = {
  complete: "完成",
  reopen: "重开",
  reassign: "改派",
  mount: "挂载",
  import: "导入标记",
  skip: "不适用",
  restore: "恢复待办",
};

/* ------------------------------------------------------------------ loader / action */

export async function loader({ request }: { request: Request }) {
  const user = requireUserOrRedirect(request);
  const url = new URL(request.url);
  const requestedView = url.searchParams.get("view");
  const view: View = requestedView === "board" ? "board" : requestedView === "stuck" ? "stuck" : "summary";
  const requestedDim = url.searchParams.get("dim") ?? "order";
  const dim: Dimension = DIMENSIONS.some((item) => item.value === requestedDim) ? (requestedDim as Dimension) : "order";
  const filters: OrderFilters = {
    ...(url.searchParams.get("q") ? { q: url.searchParams.get("q")! } : {}),
    ...(url.searchParams.get("customer") ? { customer: url.searchParams.get("customer")! } : {}),
    ...(url.searchParams.get("factory") ? { factory: url.searchParams.get("factory")! } : {}),
    ...(url.searchParams.get("salespersonId") ? { salespersonId: url.searchParams.get("salespersonId")! } : {}),
    ...(url.searchParams.get("trackerId") ? { trackerId: url.searchParams.get("trackerId")! } : {}),
    ...(url.searchParams.get("orgId") ? { orgId: url.searchParams.get("orgId")! } : {}),
    ...(url.searchParams.get("month") ? { month: url.searchParams.get("month")! } : {}),
  };
  const detailId = url.searchParams.get("order");
  // 详情只查这一单；摘要列表只查当前页（默认 20 条），看板/卡点才需要全量
  const detail = detailId ? getOrder(user, detailId) : null;
  const sampleProgress = detail && detail.order.itemNo ? orderSampleProgress({ id: detail.order.id }) : [];
  const organizations = user.role === "admin" ? listOrganizations(user).filter((item) => item.status === "active") : [];
  const summary = view === "summary";
  const summaryPage = summary ? ordersPage(user, filters, pagingOf(url.searchParams, 20)) : null;
  const allOrders = summary ? [] : listOrders(user, filters);
  const facets = orderFacetsFor(user, filters);
  const paging = pagingOf(url.searchParams, 20);
  const stuck = view === "stuck" ? stuckPage(allOrders, paging) : null;
  const groups =
    view === "board"
      ? groupOrders(allOrders, dim).map(({ key, label, drill, progress, overdue, nodes, orders }) => ({
          key,
          label,
          drill,
          progress,
          overdue,
          nodes,
          count: orders.length,
          orders: orders.slice(0, 6).map(({ id, contract, factory, progressPercent }) => ({ id, contract, factory, progressPercent })),
        }))
      : [];
  const leadership = isLeadershipUser(user);
  const linkableSamples = detail && !detail.order.itemNo ? sampleLinkCandidates(200) : [];
  const canLinkSample = detail
    ? !leadership &&
      (user.role === "admin" ||
        detail.order.createdBy === user.id ||
        (user.role === "manager" && Boolean(user.orgId) && user.orgId === detail.order.orgId))
    : false;
  const canDeleteOrder = canLinkSample;
  const collaboration = orderCollaborationSettingsView();
  const canManageReceivers =
    collaboration.receiverMode && user.role === "manager" && Boolean(user.orgId) && organizationKind(user.orgId) === "department";
  return {
    me: { id: user.id, name: user.name, role: user.role, orgId: user.orgId },
    view,
    dim,
    filters,
    orders: summaryPage ? { ...summaryPage, rows: summaryPage.rows.map(toSummaryRow) } : { ...EMPTY_ORDER_PAGE, total: allOrders.length },
    groups,
    stuck,
    facets,
    detail,
    sampleProgress,
    linkableSamples,
    canLinkSample,
    canDeleteOrder,
    organizations: organizations.map((item) => ({ id: item.id, name: item.name })),
    leadership,
    canViewAllOrgs: user.role === "admin" || leadership,
    canManageReceivers,
    receiverMode: collaboration.receiverMode,
    receiverMembers: canManageReceivers && user.orgId ? listOrgReceivers(user.orgId) : [],
    requests: listCollaborationRequests(user),
  };
}

export async function action({ request }: { request: Request }): Promise<Response> {
  const user = requireUserOrRedirect(request);
  const payload = await readPayload(request);
  const intent = String(payload.intent);
  if (intent === "create-order") {
    const result = createOrderManually(
      user,
      {
        customerContractNo: String(payload.customerContractNo ?? ""),
        poNo: String(payload.poNo ?? ""),
        salespersonName: String(payload.salespersonName ?? ""),
        customerName: String(payload.customerName ?? ""),
        itemNo: String(payload.itemNo ?? ""),
        paymentTerms: String(payload.paymentTerms ?? ""),
        factory: String(payload.factory ?? ""),
        factoryContractNo: String(payload.factoryContractNo ?? ""),
        factoryContractDue: typeof payload.factoryContractDue === "string" ? payload.factoryContractDue : null,
        customerContractEtd: typeof payload.customerContractEtd === "string" ? payload.customerContractEtd : null,
        specialOps: String(payload.specialOps ?? ""),
      },
      String(payload.orgId ?? ""),
    );
    return result.ok ? ok(result.data) : fail(result.code, result.message, result.status);
  }
  if (intent === "delete-order") {
    const orderId = String(payload.orderId ?? "");
    if (!orderId) return fail("VALIDATION_ERROR", "参数不完整", 400);
    const result = deleteOrder(user, orderId);
    return result.ok ? ok(result.data) : fail(result.code, result.message, result.status);
  }
  if (intent === "sample-link") {
    const orderId = String(payload.orderId ?? "");
    const sampleId = String(payload.sampleId ?? "");
    if (!orderId || !sampleId) return fail("VALIDATION_ERROR", "参数不完整", 400);
    const result = linkSampleToOrder(user, orderId, sampleId);
    return result.ok ? ok(result.data) : fail(result.code, result.message, result.status);
  }
  if (intent !== "node") return fail("VALIDATION_ERROR", "未知操作", 400);
  const orderId = String(payload.orderId ?? "");
  const code = String(payload.code ?? "");
  const actionName = String(payload.action ?? "");
  if (!orderId || !code || !["complete", "reopen", "assign", "unmount", "skip", "restore"].includes(actionName)) {
    return fail("VALIDATION_ERROR", "参数不完整", 400);
  }
  const result = updateOrderNode(user, orderId, code, {
    action: actionName as "complete" | "reopen" | "assign" | "unmount" | "skip" | "restore",
    ...(typeof payload.assigneeId === "string" || payload.assigneeId === null ? { assigneeId: payload.assigneeId as string | null } : {}),
  });
  return result.ok ? ok(result.data) : fail(result.code, result.message, result.status);
}

/* ------------------------------------------------------------------ 小工具 */

function nodeTone(node: OrderNodeRow): { label: string; color: string } {
  if (node.status === "done") return { label: "已完成", color: "success" };
  if (node.status === "skipped") return { label: "不适用", color: "default" };
  if (node.blocked) return { label: "待前置", color: "default" };
  if (node.overdueDays > 0) return { label: `逾期 ${node.overdueDays} 天`, color: "error" };
  if (node.status === "in_progress") return { label: "进行中", color: "processing" };
  return { label: "待办", color: "default" };
}

function canEditNode(me: { id: string; role: string; orgId: string | null }, order: OrderRow, node: OrderNodeRow): boolean {
  if (order.access.readOnly) return false;
  return order.access.canEditNodes || node.assigneeId === me.id;
}

function canAssignNode(me: { id: string; role: string; orgId: string | null }, order: OrderRow, node: OrderNodeRow): boolean {
  if (order.access.readOnly) return false;
  if (order.access.canAssign) return true;
  return (
    order.access.canReassignDept &&
    Boolean(me.orgId) &&
    (node.assigneeOrgId === me.orgId || (!node.assigneeId && node.department === "product"))
  );
}

function monthOf(value: string | null): string {
  return value ? value.slice(0, 7) : "未填交货期";
}

/* ------------------------------------------------------------------ 页面 */

export default function OrdersPage(): React.ReactElement {
  const data = useLoaderData<typeof loader>();
  const navigation = useNavigation();
  const busy = navigation.state !== "idle";
  const [params, setParams] = useSearchParams();
  const revalidator = useRevalidator();
  const fetcher = useFetcher<OrderActionData>();
  const { message } = AntdApp.useApp();
  const [importOpen, setImportOpen] = useState(false);
  const [receiverOpen, setReceiverOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [createForm] = Form.useForm<CreateOrderValues>();
  const handledAction = useRef<OrderActionData | null>(null);

  const orderId = params.get("order");
  const detail = data.detail;
  const me = data.me;

  const FILTER_KEYS = ["q", "customer", "factory", "salespersonId", "trackerId", "orgId", "month"] as const;
  const patchMany = (entries: Array<[string, string | null]>): void => {
    const next = new URLSearchParams(params);
    for (const [key, value] of entries) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    // 改筛选或切换视图时回到第 1 页，避免停在不存在的页码上
    if (entries.some(([key]) => key === "view" || (FILTER_KEYS as readonly string[]).includes(key))) next.delete("page");
    setParams(next, { replace: true });
  };
  const patch = (key: string, value: string | null): void => patchMany([[key, value]]);
  const openOrder = (id: string): void => patch("order", id);
  const closeOrder = (): void => patch("order", null);
  const hasFilters = FILTER_KEYS.some((key) => Boolean(params.get(key)));
  const fromBoard = params.get("from") === "board";
  const clearFilters = (): void =>
    patchMany([...FILTER_KEYS.map((key) => [key, null] as [string, string | null]), ["from", null], ["view", fromBoard ? "board" : null]]);

  useEffect(() => {
    if (fetcher.state !== "idle" || !fetcher.data || handledAction.current === fetcher.data) return;
    handledAction.current = fetcher.data;
    if (fetcher.data.ok) {
      if (fetcher.data.data?.deleted) {
        void message.success("订单已删除");
        patch("order", null);
      } else if (fetcher.data.data?.id && fetcher.data.data.contract) {
        void message.success(`订单 ${fetcher.data.data.contract} 已创建`);
        setCreateOpen(false);
        patch("order", fetcher.data.data.id);
      } else {
        void message.success("已更新，汇总进度同步刷新");
      }
    } else {
      void message.error(fetcher.data.error?.message ?? "操作失败");
    }
  }, [fetcher.state, fetcher.data, message, revalidator]);

  const submitCreateOrder = (values: CreateOrderValues): void => {
    fetcher.submit(
      {
        intent: "create-order",
        ...(me.role === "admin" ? { orgId: values.orgId ?? "" } : {}),
        customerContractNo: values.customerContractNo,
        poNo: values.poNo ?? "",
        salespersonName: values.salespersonName ?? "",
        customerName: values.customerName ?? "",
        itemNo: values.itemNo ?? "",
        paymentTerms: values.paymentTerms ?? "",
        factory: values.factory ?? "",
        factoryContractNo: values.factoryContractNo ?? "",
        factoryContractDue: values.factoryContractDue ? values.factoryContractDue.format("YYYY-MM-DD") : "",
        customerContractEtd: values.customerContractEtd ? values.customerContractEtd.format("YYYY-MM-DD") : "",
        specialOps: values.specialOps ?? "",
      },
      { method: "post", encType: "application/json" },
    );
  };

  const submitNode = (
    order: OrderRow,
    node: OrderNodeRow,
    actionName: "complete" | "reopen" | "assign" | "skip" | "restore",
    assigneeId?: string | null,
  ): void => {
    fetcher.submit(
      {
        intent: "node",
        orderId: order.id,
        code: node.code,
        action: actionName,
        ...(assigneeId !== undefined ? { assigneeId } : {}),
      },
      { method: "post", encType: "application/json" },
    );
  };

  const submitSampleLink = (order: OrderRow, sampleId: string): void => {
    fetcher.submit({ intent: "sample-link", orderId: order.id, sampleId }, { method: "post", encType: "application/json" });
  };

  const submitDeleteOrder = (order: OrderRow): void => {
    fetcher.submit({ intent: "delete-order", orderId: order.id }, { method: "post", encType: "application/json" });
  };

  const exportUrl = `/api/orders/export?${new URLSearchParams({
    ...(data.filters.q ? { q: data.filters.q } : {}),
    ...(data.filters.customer ? { customer: data.filters.customer } : {}),
    ...(data.filters.factory ? { factory: data.filters.factory } : {}),
    ...(data.filters.salespersonId ? { salespersonId: data.filters.salespersonId } : {}),
    ...(data.filters.trackerId ? { trackerId: data.filters.trackerId } : {}),
    ...(data.filters.orgId ? { orgId: data.filters.orgId } : {}),
    ...(data.filters.month ? { month: data.filters.month } : {}),
  }).toString()}`;

  return (
    <Flex vertical gap="large" className="page-stack">
      <PageHeader
        title="跟单推进"
        eyebrow="ORDER TRACKING"
        description="导入亿星跟单表后，27 个流程节点自动生成；勾选完成即回写汇总进度。"
        help="汇总表字段与源表同构；看板可按订单 / 客户 / 工厂 / 销售员 / 跟单员 / 交货期月份切换。跟单员 = 第一个导入人，节点责任默认是跟单员；销售员 = 下达命令的上级（通常是组织管理者）。同一合同已被别人先导入时，后导入者需要第一个导入人批准才能一起协作（管理员可在设置 → 跟单协作里关闭审核，改为自动并入）。协作订单会显示「协作」标记：订单所属方看全部字段；协作方看全部节点，但付款方式、特殊操作隐藏。领导组可看全部组织的订单，只读。不需要做的节点点「不适用」，不计入完成率。"
        extra={
          <>
            <Button icon={<ReloadOutlined />} onClick={() => revalidator.revalidate()} loading={revalidator.state !== "idle"}>
              刷新
            </Button>
            <Button icon={<DownloadOutlined />} onClick={() => (window.location.href = exportUrl)} disabled={data.orders.total === 0}>
              导出
            </Button>
            {data.canManageReceivers ? (
              <Button icon={<TeamOutlined />} onClick={() => setReceiverOpen(true)}>
                协作接收人
              </Button>
            ) : null}
            {data.leadership ? null : (
              <>
                <Button icon={<FileExcelOutlined />} onClick={() => setImportOpen(true)}>
                  导入跟单表
                </Button>
                <Button color="primary" variant="solid" icon={<PlusOutlined />} onClick={() => setCreateOpen(true)}>
                  新建订单
                </Button>
              </>
            )}
          </>
        }
      />

      {data.leadership ? <Alert type="info" showIcon title="领导组视角：可查看全部组织的订单与节点进度，只读。" /> : null}

      <CollaborationRequestsCard requests={data.requests} me={me} onChanged={() => revalidator.revalidate()} />

      <OrderFilterBar
        filters={data.filters}
        facets={data.facets}
        onChange={patch}
        view={data.view}
        onViewChange={(value) =>
          patchMany([
            ["view", value === "summary" ? null : value],
            ["from", null],
          ])
        }
        dim={data.dim}
        onDimChange={(value) => patch("dim", value === "order" ? null : value)}
        canViewAllOrgs={data.canViewAllOrgs}
        hasFilters={hasFilters}
        fromBoard={fromBoard}
        onClear={clearFilters}
      />

      {data.view === "summary" ? (
        <SummaryTable orders={data.orders} onOpen={openOrder} showOrg={data.canViewAllOrgs} busy={busy} />
      ) : data.view === "board" ? (
        <Spin spinning={busy}>
          <Board
            groups={data.groups}
            onOpen={openOrder}
            onDrill={(key, value) =>
              patchMany([
                [key, value],
                ["view", "summary"],
                ["from", "board"],
              ])
            }
          />
        </Spin>
      ) : (
        data.stuck && <StuckTable page={data.stuck} onOpen={openOrder} showOrg={data.canViewAllOrgs} busy={busy} />
      )}

      <Drawer
        open={Boolean(orderId)}
        onClose={closeOrder}
        size={920}
        title={detail ? `${detail.order.contract}${detail.order.factory ? ` · ${detail.order.factory}` : ""}` : "订单详情"}
        destroyOnHidden
      >
        {detail ? (
          <OrderDetail
            order={detail.order}
            events={detail.events}
            members={detail.members}
            assignees={detail.assigneeOptions}
            me={me}
            busy={fetcher.state !== "idle"}
            onSubmit={submitNode}
            sampleProgress={data.sampleProgress}
            linkableSamples={data.linkableSamples}
            canLinkSample={data.canLinkSample}
            canDeleteOrder={data.canDeleteOrder}
            onSubmitSampleLink={submitSampleLink}
            onDeleteOrder={submitDeleteOrder}
          />
        ) : busy ? (
          <Flex justify="center" align="center" style={{ minHeight: 240 }}>
            <Spin size="large" description="正在加载订单详情…">
              <div style={{ width: 200, height: 96 }} />
            </Spin>
          </Flex>
        ) : (
          <Empty description="订单不存在或不在你的可见范围" />
        )}
      </Drawer>

      {importOpen && (
        <Suspense fallback={<Spin />}>
          <OrderTrackingImportDrawer
            open={importOpen}
            onClose={() => setImportOpen(false)}
            isAdmin={me.role === "admin"}
            organizations={data.organizations}
            onImported={() => revalidator.revalidate()}
          />
        </Suspense>
      )}

      <ReceiverDrawer
        open={receiverOpen}
        onClose={() => setReceiverOpen(false)}
        members={data.receiverMembers}
        onChanged={() => revalidator.revalidate()}
      />

      <FormDrawer<CreateOrderValues>
        open={createOpen}
        title="新建订单"
        form={createForm}
        onCancel={() => setCreateOpen(false)}
        onFinish={submitCreateOrder}
        submitting={fetcher.state !== "idle"}
        okText="创建订单"
        width={680}
        initialValues={me.role === "admin" && data.organizations[0] ? { orgId: data.organizations[0].id } : {}}
        formKey={createOpen ? "create" : "closed"}
        error={createOpen && fetcher.data && !fetcher.data.ok ? (fetcher.data.error?.message ?? "创建失败") : ""}
      >
        {me.role === "admin" ? (
          <Form.Item name="orgId" label="所属组织" rules={[{ required: true, message: "请选择订单所属组织" }]}>
            <Select options={data.organizations.map((item) => ({ value: item.id, label: item.name }))} placeholder="请选择组织" />
          </Form.Item>
        ) : null}
        <Flex gap="middle">
          <Form.Item
            name="customerContractNo"
            label="客户合同号"
            style={{ flex: 1 }}
            rules={[{ required: true, message: "请输入客户合同号" }]}
          >
            <Input placeholder="必填" />
          </Form.Item>
          <Form.Item name="poNo" label="PO号" style={{ flex: 1 }}>
            <Input />
          </Form.Item>
        </Flex>
        <Flex gap="middle">
          <Form.Item name="salespersonName" label="销售员" style={{ flex: 1 }}>
            <Input placeholder="按姓名匹配本组织账号" />
          </Form.Item>
          <Form.Item name="customerName" label="客户名" style={{ flex: 1 }}>
            <Input />
          </Form.Item>
        </Flex>
        <Flex gap="middle">
          <Form.Item name="paymentTerms" label="付款方式" style={{ flex: 1 }}>
            <Input placeholder="例如 T/T 30% 定金" />
          </Form.Item>
          <Form.Item name="specialOps" label="特殊操作" style={{ flex: 1 }}>
            <Input />
          </Form.Item>
        </Flex>
        <Flex gap="middle">
          <Form.Item name="factory" label="工厂" style={{ flex: 1 }}>
            <Input />
          </Form.Item>
          <Form.Item name="factoryContractNo" label="工厂合同号" style={{ flex: 1 }}>
            <Input placeholder="留空时用工厂名区分" />
          </Form.Item>
        </Flex>
        <Flex gap="middle">
          <Form.Item name="factoryContractDue" label="工厂合同交货期" style={{ flex: 1 }}>
            <DatePicker style={{ width: "100%" }} />
          </Form.Item>
          <Form.Item name="customerContractEtd" label="客户合同ETD" style={{ flex: 1 }}>
            <DatePicker style={{ width: "100%" }} />
          </Form.Item>
        </Flex>
        <Form.Item name="itemNo" label="货号">
          <Input placeholder="选填；填写后自动关联产品部同货号样品" />
        </Form.Item>
        <Typography.Text type="secondary">
          创建后会生成 27 个待办节点和产品部挂载位，节点责任人默认是当前账号；客户合同号 + 工厂不可重复。
        </Typography.Text>
      </FormDrawer>
    </Flex>
  );
}

/* ------------------------------------------------------------------ 筛选 */

function OrderFilterBar({
  filters,
  facets,
  onChange,
  view,
  onViewChange,
  dim,
  onDimChange,
  canViewAllOrgs,
  hasFilters,
  fromBoard,
  onClear,
}: {
  filters: OrderFilters;
  facets: {
    customers: string[];
    factories: string[];
    salespeople: Array<{ id: string; name: string }>;
    trackers: Array<{ id: string; name: string }>;
    orgs: Array<{ id: string; name: string }>;
  };
  onChange: (key: string, value: string | null) => void;
  view: View;
  onViewChange: (value: View) => void;
  dim: Dimension;
  onDimChange: (value: Dimension) => void;
  canViewAllOrgs: boolean;
  hasFilters: boolean;
  fromBoard: boolean;
  onClear: () => void;
}): React.ReactElement {
  const monthValue: Dayjs | null = filters.month ? dayjs(`${filters.month}-01`) : null;
  const [keyword, setKeyword] = useState(filters.q ?? "");
  useEffect(() => {
    setKeyword(filters.q ?? "");
  }, [filters.q]);
  return (
    <Card size="small">
      <Flex wrap gap="small" align="center" justify="space-between">
        <Space wrap size="small">
          {hasFilters ? (
            <Button icon={<ArrowLeftOutlined />} onClick={onClear}>
              {fromBoard ? "返回看板" : "清除筛选"}
            </Button>
          ) : null}
          <Input.Search
            allowClear
            value={keyword}
            placeholder="合同号 / PO / 货号 / 客户"
            style={{ width: 220 }}
            onChange={(event) => {
              setKeyword(event.target.value);
              if (!event.target.value) onChange("q", null);
            }}
            onSearch={(value) => onChange("q", value.trim() || null)}
          />
          {canViewAllOrgs ? (
            <Select
              allowClear
              showSearch
              placeholder="所属组织"
              style={{ width: 170 }}
              {...(filters.orgId ? { value: filters.orgId } : {})}
              options={facets.orgs.map((item) => ({ value: item.id, label: item.name }))}
              onChange={(value) => onChange("orgId", (value as string | undefined) ?? null)}
            />
          ) : null}
          <Select
            allowClear
            showSearch
            placeholder="客户"
            style={{ width: 150 }}
            {...(filters.customer ? { value: filters.customer } : {})}
            options={facets.customers.map((value) => ({ value, label: value }))}
            onChange={(value) => onChange("customer", (value as string | undefined) ?? null)}
          />
          <Select
            allowClear
            showSearch
            placeholder="工厂"
            style={{ width: 150 }}
            {...(filters.factory ? { value: filters.factory } : {})}
            options={facets.factories.map((value) => ({ value, label: value }))}
            onChange={(value) => onChange("factory", (value as string | undefined) ?? null)}
          />
          <Select
            allowClear
            showSearch
            placeholder="销售员"
            style={{ width: 150 }}
            {...(filters.salespersonId ? { value: filters.salespersonId } : {})}
            options={facets.salespeople.map((item) => ({ value: item.id, label: item.name }))}
            onChange={(value) => onChange("salespersonId", (value as string | undefined) ?? null)}
          />
          <Select
            allowClear
            showSearch
            placeholder="跟单员"
            style={{ width: 150 }}
            {...(filters.trackerId ? { value: filters.trackerId } : {})}
            options={facets.trackers.map((item) => ({ value: item.id, label: item.name }))}
            onChange={(value) => onChange("trackerId", (value as string | undefined) ?? null)}
          />
          <DatePicker
            picker="month"
            placeholder="交货期月份"
            value={monthValue}
            onChange={(value) => onChange("month", value ? value.format("YYYY-MM") : null)}
          />
        </Space>
        <Space wrap size="small">
          <Segmented<View>
            value={view}
            options={[
              { value: "summary", label: "汇总表" },
              { value: "board", label: "看板" },
              { value: "stuck", label: "卡点" },
            ]}
            onChange={onViewChange}
          />
          {view === "board" ? <Select<Dimension> value={dim} style={{ width: 140 }} options={DIMENSIONS} onChange={onDimChange} /> : null}
        </Space>
      </Flex>
    </Card>
  );
}

/* ------------------------------------------------------------------ 汇总表 */

function SummaryTable({
  orders,
  onOpen,
  showOrg,
  busy,
}: {
  orders: Paged<OrderSummaryRow>;
  onOpen: (id: string) => void;
  showOrg: boolean;
  busy: boolean;
}): React.ReactElement {
  const paging = useServerTable(orders);
  const columns = useMemo<TableColumnsType<OrderSummaryRow>>(() => {
    const base: TableColumnsType<OrderSummaryRow> = [
      {
        title: "客户合同号",
        dataIndex: "contract",
        key: "contract",
        width: 170,
        render: (value: string, row) => (
          <Space size={4}>
            <Typography.Link onClick={() => onOpen(row.id)}>{value}</Typography.Link>
            {row.collaborating ? <Tag color="purple">协作</Tag> : null}
          </Space>
        ),
      },
      ...(showOrg ? [{ title: "组织", dataIndex: "orgName", key: "orgName", width: 130 }] : []),
      { title: "PO号", dataIndex: "poNo", key: "poNo", width: 110 },
      { title: "货号", dataIndex: "itemNo", key: "itemNo", width: 120, render: (value: string) => value || "—" },
      { title: "销售员", dataIndex: "salespersonName", key: "salespersonName", width: 100 },
      { title: "跟单员", dataIndex: "trackerName", key: "trackerName", width: 110 },
      { title: "客户名", dataIndex: "customerName", key: "customerName", width: 110 },
      {
        title: "付款方式",
        dataIndex: "paymentTerms",
        key: "paymentTerms",
        width: 140,
        render: (value: string, row) => (row.crossOrg ? <Typography.Text type="secondary">仅所属组织可见</Typography.Text> : value || "—"),
      },
      { title: "工厂", dataIndex: "factory", key: "factory", width: 110 },
      { title: "工厂合同号", dataIndex: "factoryContractNo", key: "factoryContractNo", width: 150 },
      {
        title: "工厂合同交货期",
        dataIndex: "factoryDue",
        key: "factoryDue",
        width: 130,
        render: (value: string | null, row) => {
          if (!value) return <Typography.Text type="secondary">—</Typography.Text>;
          const late = row.progressPercent < 100 && value < dayjs().format("YYYY-MM-DD");
          return <Typography.Text {...(late ? { type: "danger" as const } : {})}>{value}</Typography.Text>;
        },
      },
      { title: "客户合同ETD", dataIndex: "customerEtd", key: "customerEtd", width: 120 },
      {
        title: "特殊操作",
        dataIndex: "specialOps",
        key: "specialOps",
        width: 140,
        render: (value: string, row) => (row.crossOrg ? <Typography.Text type="secondary">仅所属组织可见</Typography.Text> : value || "—"),
      },
      {
        title: "完成率",
        key: "progress",
        width: 150,
        render: (_value, row) => <Progress percent={row.progressPercent} size="small" />,
      },
      {
        title: "滞后",
        key: "overdue",
        width: 80,
        render: (_value, row) => {
          const overdue = row.nodes.filter((node) => node.department === "sales" && node.overdueDays > 0).length;
          return overdue ? <Tag color="error">{overdue} 个</Tag> : <Typography.Text type="secondary">—</Typography.Text>;
        },
      },
    ];
    const nodeColumns: TableColumnsType<OrderSummaryRow> = ORDER_NODE_CATALOG.map((definition) => ({
      title: definition.label,
      key: definition.code,
      width: 96,
      render: (_value, row) => {
        const node = row.nodes.find((item) => item.code === definition.code);
        if (!node) return "—";
        if (node.status === "skipped") {
          return (
            <Tooltip title="本单不适用">
              <Typography.Text type="secondary">/</Typography.Text>
            </Tooltip>
          );
        }
        if (definition.sourceKind === "date") {
          return node.dueDate ? (
            <Typography.Text {...(node.overdueDays ? { type: "danger" as const } : {})}>{node.dueDate}</Typography.Text>
          ) : (
            "—"
          );
        }
        if (node.status === "done") {
          return (
            <Tooltip
              title={
                node.remark ||
                `${node.completedByName || "—"} ${node.completedAt ? dayjs(node.completedAt).format("YYYY-MM-DD HH:mm") : ""}`
              }
            >
              <CheckCircleFilled style={{ color: "#389e0d" }} />
            </Tooltip>
          );
        }
        if (node.blocked) return <Tag>待前置</Tag>;
        if (node.overdueDays > 0) return <Tag color="error">逾期</Tag>;
        return "—";
      },
    }));
    return [
      ...base,
      ...nodeColumns,
      {
        title: "操作",
        key: "actions",
        width: 80,
        fixed: "right",
        ellipsis: false,
        render: (_value, row) => <Typography.Link onClick={() => onOpen(row.id)}>详情</Typography.Link>,
      },
    ];
  }, [onOpen, showOrg]);

  const table = useMemo(() => dataTable<OrderSummaryRow>({ columns }), [columns]);
  return (
    <Card>
      {orders.total ? (
        <Table<OrderSummaryRow>
          {...table}
          rowKey="id"
          size="small"
          dataSource={orders.rows}
          loading={busy}
          pagination={paging.pagination}
          onChange={paging.onTableChange}
        />
      ) : (
        <Empty description="还没有订单。可以点右上角「导入跟单表」批量导入，或用「新建订单」手动录入。" />
      )}
    </Card>
  );
}

/* ------------------------------------------------------------------ 卡点 */

type StuckRow = {
  key: string;
  orderId: string;
  contract: string;
  factory: string;
  orgName: string;
  nodeName: string;
  assigneeName: string;
  dueDate: string | null;
  overdueDays: number;
  blocked: boolean;
  blockedBy: string;
  trackerName: string;
  salespersonName: string;
};

/**
 * 卡点视图：按负责人汇总「逾期未完成」与「前置未完成」的节点。
 * 销售员用这个视图判断哪些同事在订单的哪一步停住了；口径与订单详情一致。
 */
function stuckPage(orders: OrderRow[], paging: ReturnType<typeof pagingOf>) {
  const list: StuckRow[] = [];
  for (const order of orders) {
    for (const node of order.nodes) {
      if (!node.isMounted || node.status === "done" || node.status === "skipped") continue;
      if (!node.overdueDays && !node.blocked) continue;
      list.push({
        key: `${order.id}:${node.id}`,
        orderId: order.id,
        contract: order.contract,
        factory: order.factory,
        orgName: order.orgName,
        nodeName: node.name,
        assigneeName: node.assigneeName || "未指派",
        dueDate: node.dueDate,
        overdueDays: node.overdueDays,
        blocked: node.blocked,
        blockedBy: node.blockedBy.map((item) => item.name).join("、"),
        trackerName: order.trackerName,
        salespersonName: order.salespersonName,
      });
    }
  }
  const rows = list.toSorted(
    (left, right) => left.assigneeName.localeCompare(right.assigneeName, "zh-CN") || right.overdueDays - left.overdueDays,
  );

  const people = new Set(rows.map((row) => row.assigneeName)).size;
  const orderCount = new Set(rows.map((row) => row.orderId)).size;
  const page = Math.min(paging.page, Math.max(1, Math.ceil(rows.length / paging.size)));
  return {
    people,
    orderCount,
    page,
    size: paging.size,
    total: rows.length,
    sort: { key: "assigneeName", direction: "asc" as const },
    rows: rows.slice((page - 1) * paging.size, page * paging.size),
  };
}

function StuckTable({
  page,
  onOpen,
  showOrg,
  busy,
}: {
  page: ReturnType<typeof stuckPage>;
  onOpen: (id: string) => void;
  showOrg: boolean;
  busy: boolean;
}): React.ReactElement {
  const { people, orderCount, rows } = page;
  const paging = useServerTable(page);

  const columns = useMemo<TableColumnsType<StuckRow>>(() => {
    const base: TableColumnsType<StuckRow> = [
      {
        title: "负责人",
        dataIndex: "assigneeName",
        key: "assigneeName",
        width: 130,
        render: (value: string) => (value === "未指派" ? <Tag>未指派</Tag> : <Typography.Text strong>{value}</Typography.Text>),
      },
      {
        title: "卡点",
        key: "state",
        width: 130,
        render: (_value, row) =>
          row.overdueDays ? (
            <Tag color="error">逾期 {row.overdueDays} 天</Tag>
          ) : (
            <Tooltip title={`等待前置：${row.blockedBy || "—"}`}>
              <Tag color="gold">待前置</Tag>
            </Tooltip>
          ),
      },
      { title: "节点", dataIndex: "nodeName", key: "nodeName", width: 150 },
      {
        title: "订单",
        key: "order",
        width: 250,
        render: (_value, row) => (
          <Space size={4}>
            <Typography.Link onClick={() => onOpen(row.orderId)}>{row.contract}</Typography.Link>
            {row.factory ? <Typography.Text type="secondary">{row.factory}</Typography.Text> : null}
          </Space>
        ),
      },
      { title: "截止", dataIndex: "dueDate", key: "dueDate", width: 110, render: (value: string | null) => value ?? "—" },
      { title: "跟单员", dataIndex: "trackerName", key: "trackerName", width: 110, render: (value: string) => value || "—" },
      {
        title: "销售员",
        dataIndex: "salespersonName",
        key: "salespersonName",
        width: 130,
        render: (value: string) => value || "—",
      },
    ];
    if (showOrg) {
      base.push({ title: "所属组织", dataIndex: "orgName", key: "orgName", width: 150, render: (value: string) => value || "—" });
    }
    return base;
  }, [onOpen, showOrg]);

  const table = useMemo(() => dataTable<StuckRow>({ columns }), [columns]);

  return (
    <Card>
      <Flex vertical gap="small">
        <Flex gap="small" wrap align="center">
          <Typography.Text type="secondary">卡点口径：未完成且已过截止日，或前置节点未完成（「不适用」不计）。</Typography.Text>
          <Tag color="error">{page.total} 个卡点</Tag>
          <Tag>{people} 位同事</Tag>
          <Tag>{orderCount} 张订单</Tag>
        </Flex>
        {rows.length ? (
          <Table<StuckRow>
            {...table}
            rowKey="key"
            size="small"
            dataSource={rows}
            loading={busy}
            pagination={paging.pagination}
            onChange={paging.onTableChange}
          />
        ) : (
          <Empty description="暂无逾期或等待前置的节点。" />
        )}
      </Flex>
    </Card>
  );
}

/* ------------------------------------------------------------------ 看板 */

type Group = {
  key: string;
  label: string;
  drill: { key: string; value: string } | null;
  orders: OrderRow[];
  progress: number;
  overdue: number;
  nodes: number;
};

function groupOrders(orders: OrderRow[], dim: Dimension): Group[] {
  const map = new Map<string, Group>();
  for (const order of orders) {
    let key = "";
    let label = "";
    let drill: Group["drill"] = null;
    if (dim === "order") {
      key = order.contract;
      label = order.contract;
      drill = { key: "q", value: order.contract };
    } else if (dim === "customer") {
      key = order.customerName || "未填客户";
      label = key;
      drill = order.customerName ? { key: "customer", value: order.customerName } : null;
    } else if (dim === "factory") {
      key = order.factory || "未填工厂";
      label = key;
      drill = order.factory ? { key: "factory", value: order.factory } : null;
    } else if (dim === "salesperson") {
      key = order.salespersonId ?? order.salespersonName ?? "未分配";
      label = order.salespersonName || "未分配销售员";
      drill = order.salespersonId ? { key: "salespersonId", value: order.salespersonId } : null;
    } else if (dim === "tracker") {
      key = order.createdBy;
      label = order.trackerName || "未知跟单员";
      drill = { key: "trackerId", value: order.createdBy };
    } else {
      key = monthOf(order.factoryDue);
      label = key;
      drill = order.factoryDue ? { key: "month", value: monthOf(order.factoryDue) } : null;
    }
    const group = map.get(key) ?? { key, label, drill, orders: [], progress: 0, overdue: 0, nodes: 0 };
    group.orders.push(order);
    map.set(key, group);
  }
  for (const group of map.values()) {
    const salesNodes = group.orders.flatMap((order) => order.nodes.filter((node) => node.department === "sales" && node.isMounted));
    group.nodes = salesNodes.length;
    group.progress = group.orders.length
      ? Math.round(group.orders.reduce((sum, order) => sum + order.progressPercent, 0) / group.orders.length)
      : 0;
    group.overdue = salesNodes.filter((node) => node.overdueDays > 0).length;
  }
  return [...map.values()].toSorted((a, b) => a.label.localeCompare(b.label, "zh-Hans-CN"));
}

function Board({
  groups,
  onOpen,
  onDrill,
}: {
  groups: Awaited<ReturnType<typeof loader>>["groups"];
  onOpen: (id: string) => void;
  onDrill: (key: string, value: string) => void;
}): React.ReactElement {
  if (!groups.length)
    return (
      <Card>
        <Empty description="没有可展示的订单" />
      </Card>
    );
  return (
    <Flex wrap gap="middle" align="stretch">
      {groups.map((group) => (
        <Card
          key={group.key}
          size="small"
          style={{ width: 320 }}
          title={
            <Flex justify="space-between" align="center">
              <Typography.Text strong>{group.label}</Typography.Text>
              {group.drill ? (
                <Tooltip title="切到汇总表，只看这一组的订单">
                  <Typography.Link onClick={() => onDrill(group.drill!.key, group.drill!.value)}>查看明细</Typography.Link>
                </Tooltip>
              ) : null}
            </Flex>
          }
        >
          <Flex vertical gap={6}>
            <Flex justify="space-between" align="center">
              <Typography.Text type="secondary">
                {group.count} 单 · {group.nodes} 个节点
              </Typography.Text>
              {group.overdue ? <Tag color="error">滞后 {group.overdue}</Tag> : <Tag color="green">无滞后</Tag>}
            </Flex>
            <Progress percent={group.progress} size="small" />
            <Flex vertical gap={4} style={{ marginTop: 4 }}>
              {group.orders.slice(0, 6).map((order) => (
                <Flex key={order.id} justify="space-between" align="center" gap="small">
                  <Typography.Link onClick={() => onOpen(order.id)} ellipsis>
                    {order.contract}
                    {order.factory ? ` · ${order.factory}` : ""}
                  </Typography.Link>
                  <Typography.Text type={order.progressPercent === 100 ? "success" : "secondary"} style={{ whiteSpace: "nowrap" }}>
                    {order.progressPercent}%
                  </Typography.Text>
                </Flex>
              ))}
              {group.count > 6 ? <Typography.Text type="secondary">等 {group.count} 单</Typography.Text> : null}
            </Flex>
          </Flex>
        </Card>
      ))}
    </Flex>
  );
}

/* ------------------------------------------------------------------ 详情 */

function OrderDetail({
  order,
  events,
  members,
  me,
  assignees,
  busy,
  onSubmit,
  sampleProgress,
  linkableSamples,
  canLinkSample,
  canDeleteOrder,
  onSubmitSampleLink,
  onDeleteOrder,
}: {
  order: OrderRow;
  events: OrderEventRow[];
  members: OrderMember[];
  me: { id: string; role: string; orgId: string | null };
  assignees: OrderAssigneeOption[];
  busy: boolean;
  onSubmit: (
    order: OrderRow,
    node: OrderNodeRow,
    action: "complete" | "reopen" | "assign" | "skip" | "restore",
    assigneeId?: string | null,
  ) => void;
  sampleProgress: OrderSampleProgress[];
  linkableSamples: SampleLinkCandidate[];
  canLinkSample: boolean;
  canDeleteOrder: boolean;
  onSubmitSampleLink: (order: OrderRow, sampleId: string) => void;
  onDeleteOrder: (order: OrderRow) => void;
}): React.ReactElement {
  const salesNodes = order.nodes.filter((node) => node.department === "sales").toSorted((a, b) => a.seq - b.seq);
  const productNodes = order.nodes.filter((node) => node.department === "product").toSorted((a, b) => a.seq - b.seq);
  const assignOptions = assignees.map((item) => ({ value: item.id, label: item.label }));
  const sensitive = order.crossOrg ? "仅所属组织可见" : null;
  const { modal } = AntdApp.useApp();
  // 取消二次确认后强制重挂行，让受控的勾选框 / 负责人下拉回退到服务端状态，避免界面先行变化
  const [resetTick, setResetTick] = useState(0);
  const [linkSampleId, setLinkSampleId] = useState<string | undefined>(undefined);

  const confirmNodeAction = (title: string, content: string, run: () => void): void => {
    modal.confirm({
      title,
      content,
      okText: "确认",
      cancelText: "取消",
      onOk: run,
      onCancel: () => setResetTick((tick) => tick + 1),
    });
  };

  const assignLabel = (node: OrderNodeRow, assigneeId: string): string =>
    assignOptions.find((item) => item.value === assigneeId)?.label ?? (node.assigneeId === assigneeId ? node.assigneeName : "") ?? "";

  const renderNode = (node: OrderNodeRow): React.ReactElement => {
    const editable = canEditNode(me, order, node);
    const canAssign = canAssignNode(me, order, node);
    const tone = nodeTone(node);
    const skipped = node.status === "skipped";
    const metaText = [
      node.dueDate ? `截止 ${node.dueDate}` : "",
      node.status === "done" && node.completedAt
        ? `${node.completedByName || "—"} · ${dayjs(node.completedAt).format("YYYY-MM-DD HH:mm")}`
        : "",
    ]
      .filter(Boolean)
      .join(" · ");
    // 当前负责人可能来自其他部门、不在本账号的候选列表里：补一条同名选项，绝不回显原始 id
    const nodeAssignOptions =
      node.assigneeId && !assignOptions.some((item) => item.value === node.assigneeId)
        ? [...assignOptions, { value: node.assigneeId, label: node.assigneeName || "已指派" }]
        : assignOptions;
    const moreMenu = (
      <Dropdown
        trigger={["click"]}
        disabled={busy}
        menu={{
          items: [
            {
              key: "skip",
              label: skipped ? "恢复为待办" : "标记不适用",
            },
          ],
          onClick: ({ key }) => {
            if (key !== "skip") return;
            confirmNodeAction(
              skipped ? "确认恢复节点" : "确认标记不适用",
              skipped
                ? `确认将「${node.name}」恢复为待办？恢复后重新计入完成率。`
                : `确认将「${node.name}」标记为不适用？不适用节点不计入完成率。`,
              () => onSubmit(order, node, skipped ? "restore" : "skip"),
            );
          },
        }}
      >
        <Button type="text" size="small" icon={<MoreOutlined />} disabled={busy} aria-label="更多操作" />
      </Dropdown>
    );
    return (
      <Flex
        key={`${node.code}:${resetTick}`}
        vertical
        gap={4}
        style={{ padding: "8px 0", borderBottom: "1px solid var(--ant-color-split)" }}
      >
        <Flex align="center" justify="space-between" gap="small" wrap>
          <Space size="small" wrap>
            {node.department === "product" && !node.isMounted ? <Tag color="default">未挂载</Tag> : null}
            <Checkbox
              checked={node.status === "done"}
              disabled={!editable || busy || skipped || (node.blocked && node.status !== "done")}
              onChange={(event) => {
                const nextDone = event.target.checked;
                confirmNodeAction(
                  nextDone ? "确认完成节点" : "确认重开节点",
                  `确认将「${node.name}」标记为${nextDone ? "已完成" : "待办"}？`,
                  () => onSubmit(order, node, nextDone ? "complete" : "reopen"),
                );
              }}
            >
              <Typography.Text strong>{node.name}</Typography.Text>
            </Checkbox>
          </Space>
          <Flex align="center" gap={8} style={{ flexShrink: 0, marginLeft: "auto" }}>
            <Typography.Text
              type="secondary"
              {...(metaText ? { ellipsis: { tooltip: metaText } } : {})}
              style={{ width: 240, display: "inline-block", textAlign: "right" }}
            >
              {metaText || " "}
            </Typography.Text>
            <div style={{ width: 110, textAlign: "right", whiteSpace: "nowrap" }}>
              <Tag color={tone.color}>{tone.label}</Tag>
            </div>
            {canAssign ? (
              <Select
                size="small"
                allowClear={order.access.canAssign}
                showSearch={{ optionFilterProp: "label" }}
                placeholder="未指派"
                style={{ width: 180 }}
                {...(node.assigneeId ? { value: node.assigneeId } : {})}
                options={nodeAssignOptions}
                disabled={busy}
                onChange={(value) => {
                  const nextId = (value as string | undefined) ?? null;
                  const label = nextId ? assignLabel(node, nextId) : "";
                  confirmNodeAction(
                    nextId ? "确认改派节点" : "确认清空责任人",
                    nextId ? `确认将「${node.name}」改派给 ${label}？` : `确认清空「${node.name}」的责任人？`,
                    () => onSubmit(order, node, "assign", nextId),
                  );
                }}
              />
            ) : null}
            {editable ? moreMenu : null}
          </Flex>
        </Flex>
        {node.blockedBy.length ? (
          <Alert
            type="warning"
            showIcon
            title={`上游卡点：${node.blockedBy
              .map((item) => `${item.name}（${item.assigneeName || "未指派"}${item.dueDate ? ` · 截止 ${item.dueDate}` : ""}）`)
              .join("、")}`}
          />
        ) : null}
        {node.remark ? <Typography.Text type="secondary">备注：{node.remark}</Typography.Text> : null}
      </Flex>
    );
  };

  return (
    <Flex vertical gap="middle">
      {order.access.readOnly ? <Alert type="info" showIcon title="领导组只读：可查看全部进度与操作记录，不能修改节点或改派。" /> : null}
      {order.access.salespersonView ? (
        <Alert type="info" showIcon title="销售员视角：可查看整单节点、负责人与卡点，节点操作由跟单员或责任人完成。" />
      ) : null}
      {!order.access.readOnly && order.crossOrg ? (
        <Alert type="warning" showIcon title="跨组织协作订单：付款方式与特殊操作仅订单所属组织可见。" />
      ) : null}
      <Descriptions
        size="small"
        bordered
        column={2}
        items={[
          { key: "contract", label: "客户合同号", children: order.contract },
          { key: "org", label: "所属组织", children: order.orgName || "—" },
          { key: "po", label: "PO号", children: order.poNo || "—" },
          { key: "itemNo", label: "货号", children: order.itemNo || "—" },
          { key: "salesperson", label: "销售员", children: order.salespersonName || "—" },
          { key: "tracker", label: "跟单员", children: order.trackerName || "—" },
          { key: "customer", label: "客户名", children: order.customerName || "—" },
          { key: "payment", label: "付款方式", children: sensitive ?? (order.paymentTerms || "—") },
          { key: "factory", label: "工厂", children: order.factory || "—" },
          { key: "factoryContract", label: "工厂合同号", children: order.factoryContractNo || "—" },
          { key: "factoryDue", label: "工厂合同交货期", children: order.factoryDue || "—" },
          { key: "customerEtd", label: "客户合同ETD", children: order.customerEtd || "—" },
          { key: "special", label: "特殊操作", children: sensitive ?? (order.specialOps || "—") },
        ]}
      />
      <Progress percent={order.progressPercent} />

      <Card
        size="small"
        title={`流程节点（${salesNodes.filter((node) => node.status === "done").length}/${salesNodes.filter((node) => node.status !== "skipped").length}${
          salesNodes.some((node) => node.status === "skipped")
            ? `，${salesNodes.filter((node) => node.status === "skipped").length} 个不适用`
            : ""
        }）`}
      >
        <Flex vertical>{salesNodes.map(renderNode)}</Flex>
      </Card>

      <Card size="small" title="产品部样品进度（按货号或手动关联，产品部勾选即完成）">
        {!order.itemNo ? (
          <Flex vertical gap="small">
            <Typography.Text type="secondary">
              本单没有填写货号，可以从产品部样品里选择一张补关联；已关联过的样品仍可继续选择，一个货号可对应多张跟单表。关联后自动回填货号并显示产品进度。
            </Typography.Text>
            {canLinkSample ? (
              linkableSamples.length ? (
                <Space wrap>
                  <Select
                    allowClear
                    showSearch={{ optionFilterProp: "label" }}
                    placeholder="选择样品"
                    style={{ width: 380 }}
                    value={linkSampleId}
                    options={linkableSamples.map((item) => ({
                      value: item.id,
                      label: `${item.itemNo} · ${item.designer || "未填设计师"} · ${item.factory || "—"} · ${item.orgName}${
                        item.linkedOrderCount ? ` · 已关联 ${item.linkedOrderCount} 单` : ""
                      }`,
                    }))}
                    onChange={(value) => setLinkSampleId(value as string | undefined)}
                  />
                  <Button
                    type="primary"
                    loading={busy}
                    disabled={!linkSampleId}
                    onClick={() => {
                      if (!linkSampleId) return;
                      onSubmitSampleLink(order, linkSampleId);
                      setLinkSampleId(undefined);
                    }}
                  >
                    关联样品
                  </Button>
                </Space>
              ) : (
                <Typography.Text type="secondary">暂无可关联样品。</Typography.Text>
              )
            ) : (
              <Typography.Text type="secondary">当前账号没有关联样品的权限（仅订单导入人或管理者可操作）。</Typography.Text>
            )}
          </Flex>
        ) : !sampleProgress.length ? (
          <Typography.Text type="secondary">
            货号 {order.itemNo} 还没有对应的样品记录；产品部导入《样品跟进流程》后会自动关联。
          </Typography.Text>
        ) : (
          <Flex vertical gap="middle">
            {sampleProgress.map((sample) => (
              <Flex key={sample.sampleId} vertical gap={4}>
                <Space size="small" wrap>
                  <Typography.Text strong>货号 {sample.itemNo}</Typography.Text>
                  <Tag>{sample.sampleOrgName}</Tag>
                  <Tag color="green">
                    已完成 {sample.doneCount}/{sample.nodes.filter((node) => node.status !== "skipped").length}
                  </Tag>
                  <a href={`/samples?sample=${sample.sampleId}`}>查看样品</a>
                </Space>
                {sample.nodes.map((node) => {
                  const isLine = node.code === "line_inspection";
                  const lineNeeded = isLine && node.remark.startsWith("需要");
                  const lineWaived = isLine && node.remark.startsWith("不需要");
                  return (
                    <Flex key={node.code} align="center" justify="space-between" gap="small" wrap>
                      <Checkbox checked={node.status === "done"} disabled>
                        <Typography.Text>{node.name}</Typography.Text>
                      </Checkbox>
                      <Space size="small" wrap>
                        <Typography.Text type="secondary">
                          {lineNeeded || lineWaived
                            ? node.remark
                            : node.status === "done"
                              ? `${node.completedByName || "产品部"} · ${node.completedAt ? dayjs(node.completedAt).format("YYYY-MM-DD HH:mm") : ""}`
                              : node.status === "skipped"
                                ? "不适用"
                                : "待产品部完成"}
                        </Typography.Text>
                        {lineNeeded ? (
                          <Tag color="gold">需要线验</Tag>
                        ) : lineWaived ? (
                          <Tag color="green">不需要线验</Tag>
                        ) : node.status === "done" ? (
                          <Tag color="green">已完成</Tag>
                        ) : node.status === "skipped" ? (
                          <Tag>不适用</Tag>
                        ) : (
                          <Tag>待跟进</Tag>
                        )}
                      </Space>
                    </Flex>
                  );
                })}
              </Flex>
            ))}
            <Typography.Text type="secondary">产品部勾选完成即同步到这里，不需要销售额外确认。</Typography.Text>
          </Flex>
        )}
      </Card>

      <Card size="small" title="产品部挂载位（不计入销售完成率）">
        <Flex vertical>{productNodes.map(renderNode)}</Flex>
      </Card>

      <Card size="small" title="协作成员">
        {members.length ? (
          <Flex vertical gap={4}>
            {members.map((member) => (
              <Flex key={`${member.role}-${member.id}`} gap="small" align="center" wrap>
                <Tag color={member.role === "receiver" ? "purple" : "default"}>{MEMBER_ROLE_LABEL[member.role]}</Tag>
                <Typography.Text>{member.name}</Typography.Text>
                <Typography.Text type="secondary">{member.orgName || "—"}</Typography.Text>
                {member.source === "collaboration" ? <Tag color="blue">审批并入</Tag> : null}
              </Flex>
            ))}
          </Flex>
        ) : (
          <Typography.Text type="secondary">暂无协作成员</Typography.Text>
        )}
      </Card>

      {canDeleteOrder ? (
        <Card size="small" title="危险操作">
          <Flex justify="space-between" align="center" gap="middle" wrap>
            <Typography.Text type="secondary">删除订单会同时删除全部节点、操作记录、协作授权与相关通知，且无法恢复。</Typography.Text>
            <Button
              danger
              disabled={busy}
              onClick={() =>
                modal.confirm({
                  title: "确认删除订单？",
                  content: `将删除「${order.contract}${order.factory ? ` · ${order.factory}` : ""}」及其全部节点和关联记录，无法恢复。`,
                  okText: "删除",
                  okButtonProps: { danger: true },
                  cancelText: "取消",
                  onOk: () => onDeleteOrder(order),
                })
              }
            >
              删除订单
            </Button>
          </Flex>
        </Card>
      ) : null}

      <Card size="small" title="操作记录（可追溯）">
        {events.length ? (
          <Flex vertical gap={4}>
            {events.slice(0, 20).map((event) => (
              <Typography.Text key={event.id} type="secondary">
                {dayjs(event.createdAt).format("YYYY-MM-DD HH:mm")} · {event.actorName || "系统"} ·{" "}
                {EVENT_LABEL[event.action] ?? event.action} · {event.nodeName || event.nodeCode}
                {event.detail ? `（${event.detail}）` : ""}
              </Typography.Text>
            ))}
          </Flex>
        ) : (
          <Typography.Text type="secondary">暂无操作记录</Typography.Text>
        )}
      </Card>
    </Flex>
  );
}

/* ------------------------------------------------------------------ 协作申请 / 接收人 */

function CollaborationRequestsCard({
  requests,
  me,
  onChanged,
}: {
  requests: CollaborationRequestRow[];
  me: { id: string; role: string };
  onChanged: () => void;
}): React.ReactElement | null {
  const { message } = AntdApp.useApp();
  const [busy, setBusy] = useState<string | null>(null);
  if (!requests.length) return null;
  const decide = async (id: string, approve: boolean): Promise<void> => {
    setBusy(id);
    try {
      const response = await fetch("/api/orders/collaboration-requests", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ requestId: id, approve }),
      });
      const payload = (await response.json().catch(() => null)) as { ok?: boolean; error?: { message?: string } } | null;
      if (!payload?.ok) {
        void message.error(payload?.error?.message ?? "操作失败");
        return;
      }
      void message.success(approve ? "已批准协作申请" : "已拒绝协作申请");
      onChanged();
    } finally {
      setBusy(null);
    }
  };
  return (
    <Card size="small" title="协作申请">
      <Flex vertical gap="small">
        {requests.slice(0, 8).map((request) => {
          const incoming = request.status === "pending" && (me.role === "admin" || request.orderTrackerId === me.id);
          const autoJoined = request.decisionNote.includes("自动并入");
          return (
            <Flex key={request.id} justify="space-between" align="center" gap="small" wrap>
              <Space size="small" wrap>
                <Typography.Text strong>
                  {request.contract}
                  {request.factory ? ` · ${request.factory}` : ""}
                </Typography.Text>
                <Typography.Text type="secondary">
                  {request.requesterOrgName || "—"} · {request.requesterName || "—"}
                </Typography.Text>
                <Tag color={request.status === "approved" ? "green" : request.status === "rejected" ? "red" : "gold"}>
                  {request.status === "approved" ? "已并入" : request.status === "rejected" ? "已拒绝" : "待审批"}
                </Tag>
                {autoJoined ? <Tag color="blue">自动并入</Tag> : null}
              </Space>
              {incoming ? (
                <Space size="small">
                  <Button
                    size="small"
                    color="primary"
                    variant="solid"
                    loading={busy === request.id}
                    onClick={() => void decide(request.id, true)}
                  >
                    批准并入
                  </Button>
                  <Button size="small" loading={busy === request.id} onClick={() => void decide(request.id, false)}>
                    拒绝
                  </Button>
                </Space>
              ) : request.status === "pending" ? (
                <Typography.Text type="secondary">
                  {me.id === request.requesterId ? "等待订单导入人审批" : `等待订单导入人「${request.orderTrackerName || "—"}」审批`}
                </Typography.Text>
              ) : null}
            </Flex>
          );
        })}
      </Flex>
    </Card>
  );
}

function ReceiverDrawer({
  open,
  onClose,
  members,
  onChanged,
}: {
  open: boolean;
  onClose: () => void;
  members: Array<{ userId: string; name: string; active: boolean }>;
  onChanged: () => void;
}): React.ReactElement {
  const { message } = AntdApp.useApp();
  const [busy, setBusy] = useState<string | null>(null);
  const toggle = async (userId: string, active: boolean): Promise<void> => {
    setBusy(userId);
    try {
      const response = await fetch("/api/orders/receivers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ userId, active }),
      });
      const payload = (await response.json().catch(() => null)) as { ok?: boolean; error?: { message?: string } } | null;
      if (!payload?.ok) {
        void message.error(payload?.error?.message ?? "操作失败");
        return;
      }
      void message.success(active ? "已加入协作接收人" : "已移出协作接收人");
      onChanged();
    } finally {
      setBusy(null);
    }
  };
  return (
    <Drawer open={open} onClose={onClose} size={420} title="协作接收人名单">
      <Flex vertical gap="middle">
        <Typography.Text type="secondary">
          只有名单内的成员能被其他部门指派协作节点，并访问被授权的订单。领导组不能作为接收方。
        </Typography.Text>
        <Flex vertical gap="small">
          {members.length ? (
            members.map((member) => (
              <Checkbox
                key={member.userId}
                checked={member.active}
                disabled={busy === member.userId}
                onChange={(event) => void toggle(member.userId, event.target.checked)}
              >
                {member.name}
              </Checkbox>
            ))
          ) : (
            <Typography.Text type="secondary">本组织暂无可用成员</Typography.Text>
          )}
        </Flex>
      </Flex>
    </Drawer>
  );
}
