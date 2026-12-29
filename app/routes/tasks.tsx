import type React from "react";
import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { useActionData, useLoaderData, useNavigation, useNavigate, useRevalidator, useSearchParams, useSubmit } from "react-router";
import {
  Alert,
  App as AntdApp,
  Button,
  Card,
  Checkbox,
  DatePicker,
  Descriptions,
  Drawer,
  Empty,
  Flex,
  Form,
  Input,
  Progress,
  Select,
  Slider,
  Space,
  Switch,
  Table,
  Tabs,
  Tag,
  Timeline,
  Tooltip,
  Typography,
  type DescriptionsProps,
  type TableProps,
} from "antd";
import {
  CheckOutlined,
  DeleteOutlined,
  EditOutlined,
  EyeOutlined,
  FileExcelOutlined,
  BellOutlined,
  ImportOutlined,
  InboxOutlined,
  PlusOutlined,
  ProfileOutlined,
  ReloadOutlined,
  RiseOutlined,
  RollbackOutlined,
  SettingOutlined,
  SendOutlined,
  UndoOutlined,
  UserSwitchOutlined,
} from "@ant-design/icons";
import dayjs from "dayjs";
import type { UserRole } from "../../shared/types/domain";
import { confirmAction, confirmDanger, IconActionButton, RowActions, type RowAction } from "../components/crud-actions";
import { useCrudFeedback, useListParams, useServerTable } from "../components/crud-hooks";
import { FormDrawer } from "../components/crud-drawer";
import { SelectionAlert, TableToolbar } from "../components/crud-toolbar";
import { PageHeader } from "../components/page-header";
import { dataTable, SELECTION_COLUMN_WIDTH } from "../components/table-layout";
import { actionableOrderNodes, orderProgressPage } from "../lib/order-tracking/store.server";
import { actionableSampleNodes, samplesPage } from "../lib/sample-tracking/store.server";
const WecomImportDrawer = lazy(async () => ({ default: (await import("../components/wecom-import-drawer")).WecomImportDrawer }));
const OrderImportDrawer = lazy(async () => ({ default: (await import("../components/order-import-drawer")).OrderImportDrawer }));
import { OrderNodeInbox } from "../components/order-node-inbox";
import { OrderProgressOverview } from "../components/order-progress-overview";
import { SampleNodeInbox } from "../components/sample-node-inbox";
import { SampleProgressOverview } from "../components/sample-progress-overview";
const OrderTrackingImportDrawer = lazy(async () => ({
  default: (await import("../components/order-tracking-import-drawer")).OrderTrackingImportDrawer,
}));
import {
  TaskDimensionManager,
  PersonalTaskControls,
  TaskHandled,
  TaskDimensionEditor,
  TaskDimensionTags,
  type DimensionTarget,
} from "../components/task-dimensions";
import {
  buildDimensionBoard,
  createTaskWithDimensions,
  deleteTaskDimension,
  listTaskDimensions,
  moveTaskDimension,
  personalTaskStates,
  savePersonalTask,
  saveTaskDimension,
} from "../lib/task-dimensions.server";
import { db, rows as queryRows } from "../lib/db.server";
import { dimensionTones } from "../lib/dimension-tones";
import { orderDatesFromDescription } from "../lib/order-rules";
import { listOrderRules } from "../lib/order-rules.server";
import { readPayload } from "../lib/form.server";
import { listOrganizations, taskAssigneeCandidates, type AccountOption } from "../lib/organization.server";
import { pagingOf, sortOf, type Paged } from "../lib/paging";
import { sortableKeys } from "../lib/paging.server";
import { assertOrgAccess } from "../lib/session.server";
import { canCommentTask, canEditTask, canReviewTask, canReassignTask } from "../lib/task-permissions";
import { myAssistants, saveMyAssistants } from "../lib/product-role.server";
import {
  addComment,
  approveTask,
  archiveTask,
  deleteTask,
  listActivity,
  markTaskNotificationsRead,
  reportProgress,
  remindOverdueTask,
  restoreTask,
  returnTask,
  submitReview,
  updateComment,
  updateTask,
  type ServiceResult,
} from "../lib/task-service.server";
import {
  canManageTasks,
  canView,
  defaultTaskSort,
  findTaskWithOrg,
  notifyOverdueTasks,
  TASK_SORTABLE,
  taskStats,
  visibleAll,
  visiblePage,
  type TaskFilters,
} from "../lib/tasks.server";
import { requireUserOrRedirect } from "../lib/ui.server";

/* ------------------------------------------------------------------ 视图类型与字典 */

type TaskRow = {
  id: string;
  title: string;
  description: string;
  priority: string;
  status: string;
  progress: number;
  dueDate: string | null;
  ownerId: string | null;
  ownerName?: string;
  createdBy: string;
  publisher?: string;
  archivedAt: string | null;
  isPrivate: boolean;
  createdAt: string;
  updatedAt: string;
  /** 订单导入任务的外部键（合同号|节点）；手动任务为 null */
  orderKey?: string | null;
  /** 订单导入任务的工厂名；同一合同多工厂时用来区分分支 */
  orderFactory?: string | null;
  /** 组织归属（VIEW 新增字段）：管理员合并视图里显示每行属于哪个组织（D-28） */
  orgId: string | null;
  orgName: string | null;
};
type ActivityRow = {
  id: string;
  kind: string;
  authorId: string | null;
  authorName: string | null;
  content: string;
  progress: number | null;
  createdAt: string;
  editedAt: string | null;
};
/** 指派下拉的候选：admin 是全部账号，manager 是本组织成员加全局管理员 */
type Member = AccountOption;
type Me = {
  isProduct: boolean;
  assistantIds: string[];
  id: string;
  name: string;
  role: UserRole;
  orgId: string | null;
  orgName: string | null;
};
type OrgOption = { id: string; name: string; status: string };
type TaskFormValues = {
  title?: string;
  description?: string;
  priority?: string;
  ownerId?: string;
  dueDate?: dayjs.Dayjs | null;
  orgId?: string;
  isPrivate?: boolean;
  dimensionIds?: string[];
};
/** 改派只动负责人，字段刻意只有一项：服务端 `updateTask` 会按 key 是否存在决定是否改 owner_id */
type ReassignFormValues = { ownerId?: string };
type ActionResult = { ok: true; notice: string } | { error: string };

const STATUS_LABEL: Record<string, string> = { todo: "待办", in_progress: "进行中", pending_review: "待验收", completed: "已完成" };
const STATUS_COLOR: Record<string, string> = { todo: "default", in_progress: "processing", pending_review: "gold", completed: "green" };
const PRIORITY_COLOR: Record<string, string> = { P0: "red", P1: "gold", P2: "default" };
/**
 * 「待办」是最常见的初始状态，默认灰底在表格里几乎看不见；给一档更饱和的靛蓝底 + 深靛字，
 * 保持在白色行里清晰可辨，又不像主按钮那样抢层级。
 */
const TODO_STATUS_STYLE: React.CSSProperties = {
  background: "#e8f3ff",
  color: "#0958d9",
  borderColor: "#bae0ff",
};

/** 状态标签的唯一渲染入口：表格、看板、详情抽屉共用，避免各写一份颜色 */
function TaskStatusTag({ status }: { status: string }): React.ReactElement {
  return (
    <Tag color={STATUS_COLOR[status] ?? "default"} variant="filled" {...(status === "todo" ? { style: TODO_STATUS_STYLE } : {})}>
      {STATUS_LABEL[status] ?? status}
    </Tag>
  );
}
const EVENT_LABEL: Record<string, string> = {
  task_created: "创建",
  task_reassigned: "改派",
  task_moved: "调整组织",
  task_submitted: "提交验收",
  task_approved: "验收通过",
  task_returned: "退回",
  task_archived: "归档",
  task_restored: "恢复",
};
const TIMELINE_COLOR: Record<string, string> = {
  task_approved: "green",
  task_returned: "red",
  task_archived: "gray",
  task_moved: "purple",
};
const PRIORITY_OPTIONS = [
  { value: "P0", label: "P0 · 最高" },
  { value: "P1", label: "P1 · 普通" },
  { value: "P2", label: "P2 · 较低" },
];
const STATUS_OPTIONS = [
  { value: "all", label: "全部状态" },
  { value: "todo", label: "待办" },
  { value: "in_progress", label: "进行中" },
  { value: "pending_review", label: "待验收" },
  { value: "completed", label: "已完成" },
];
const RETURN_NOTE_DEFAULT = "请补充完成情况后重新提交";
/** 维度看板拖拽用的私有 MIME，避免和浏览器默认的文本拖拽混淆 */
const TASK_DRAG_TYPE = "application/x-workbench-task";
const NOTICE: Record<string, string> = {
  create: "任务已创建",
  update: "任务已保存",
  progress: "进度已更新",
  "submit-review": "已提交验收",
  approve: "已通过验收",
  return: "已退回修改",
  archive: "任务已归档",
  restore: "任务已恢复",
  delete: "任务已彻底删除",
  comment: "评论已发送",
  "edit-comment": "评论已更新",
  "move-dimension": "已移动到所选维度",
  remind: "已发送逾期提醒",
};

/**
 * 多组织时用「姓名（管理员）」区分全局账号；同组织内只显示姓名。
 *
 * 判据必须是 **`role`**，不能是「没有组织」：`users` 的约束只要求「管理员不隶属组织」，
 * 反过来的「没有组织 ⇒ 管理员」并不成立——注册后还没入组、被移出组织、组织被解散（D-24/D-32/D-33）
 * 都会产生「role=member 且 org_id 为 NULL」的账号，按旧写法会把普通成员显示成「（管理员）」。
 */
function memberLabel(member: Member): string {
  return member.role === "admin" ? `${member.name}（管理员）` : member.name;
}

function isOverdue(task: TaskRow, today: string): boolean {
  return Boolean(task.dueDate && task.dueDate < today && task.status !== "completed" && !task.archivedAt);
}

function canSendReminder(task: TaskRow, userId: string, today: string): boolean {
  return Boolean(task.ownerId && task.ownerId !== userId && isOverdue(task, today));
}

/* ------------------------------------------------------------------ loader / action */

export async function loader({ request }: { request: Request }) {
  const user = requireUserOrRedirect(request);
  const url = new URL(request.url);
  const database = db();
  notifyOverdueTasks(database);
  const canManage = canManageTasks(user);
  const assistants = myAssistants(user);
  const includeArchived = canManage && url.searchParams.get("archived") === "1";
  const status = url.searchParams.get("status") ?? undefined;
  const assignee = url.searchParams.get("assignee") ?? undefined;
  // 组织筛选器只给管理员（D-28）；其他人的组织范围由可见性条件锁死
  const org = user.role === "admin" ? (url.searchParams.get("org") ?? null) : null;
  const requestedRange = url.searchParams.get("range") ?? "all";
  const range = canManage && ["week", "month", "custom"].includes(requestedRange) ? requestedRange : "all";
  const today = dayjs().format("YYYY-MM-DD");
  const validDate = (value: string | null): string =>
    value && /^\d{4}-\d{2}-\d{2}$/.test(value) && dayjs(value).isValid() && dayjs(value).format("YYYY-MM-DD") === value ? value : "";
  const from =
    range === "custom"
      ? validDate(url.searchParams.get("from"))
      : range === "all"
        ? ""
        : dayjs()
            .subtract(range === "week" ? 7 : 30, "day")
            .format("YYYY-MM-DD");
  const to = range === "custom" ? validDate(url.searchParams.get("to")) : range === "all" ? "" : today;
  /**
   * 筛选、排序、分页**都在服务端**（口径见 app/lib/paging.ts）：URL 是唯一真相，loader 只回一页。
   * 同一份筛选条件也喂给 `taskStats()`——列表与统计必须是同一批数据的两个视图，
   * 否则「任务总数 / 完成率 / 已逾期」会随翻页变化。
   */
  const filters: TaskFilters = {
    includeArchived,
    status,
    assignee,
    orgFilter: org,
    keyword: url.searchParams.get("q") ?? undefined,
    from,
    to,
    dimension: url.searchParams.get("dimension") ?? "all",
    hideHandled: url.searchParams.get("hideHandled") === "1",
  };
  const paging = pagingOf(url.searchParams);
  const sort = sortOf(url.searchParams, sortableKeys(TASK_SORTABLE), defaultTaskSort(user));
  const taskId = url.searchParams.get("task");
  let selected: TaskRow | null = null;
  let selectedOrgId: string | null = null;
  let activity: ActivityRow[] = [];
  if (taskId) {
    const located = findTaskWithOrg(database, taskId);
    // 不存在、跨组织或无权查看：一律当作没这条任务，详情不展开（跨组织不返回 403，§4 不变式 1）
    if (located && assertOrgAccess(user, located.orgId) === null && canView(located.task, user)) {
      selected = located.task as unknown as TaskRow;
      selectedOrgId = located.orgId;
      const result = listActivity(user, taskId);
      activity = result.ok ? (result.data as unknown as ActivityRow[]) : [];
      // 打开任务即把该任务的通知标记为已读（与通知中心跳转的行为一致）
      markTaskNotificationsRead(user, taskId);
    }
  }
  const checklist = url.searchParams.get("view") === "checklist";
  const stats = taskStats(database, user, filters, today);
  const page = checklist
    ? { rows: [] as TaskRow[], page: 1, size: paging.size, total: stats.total, sort }
    : (visiblePage(database, user, filters, paging, sort, stats.total) as Paged<TaskRow>);
  /**
   * 维度看板不翻页：在**同一套筛选条件**下取全量，再按个人维度分卡片。
   * 维度筛选器只决定显示哪一格，分组仍按全部维度算——一个任务可以同时属于多个维度。
   */
  const dimensions = listTaskDimensions(user);
  const boardTasks = checklist ? visibleAll(database, user, filters, sort) : [];
  // 在本页可见的任务范围内批量取发布人，兼容无关联账号的历史记录。
  const displayed: TaskRow[] = [...page.rows, ...boardTasks, ...(selected ? [selected] : [])];
  const publishers = new Map(
    queryRows<{ id: string; name: string }>(
      database,
      "SELECT id,name FROM users WHERE id IN (SELECT value FROM json_each(?))",
      JSON.stringify([...new Set(displayed.map((task) => task.createdBy))]),
    ).map((row) => [row.id, row.name]),
  );
  for (const task of displayed) task.publisher = publishers.get(task.createdBy) ?? "历史账号";
  const personal = personalTaskStates(user, [
    ...new Set([...page.rows.map((task) => task.id), ...boardTasks.map((task) => task.id), ...(selected ? [selected.id] : [])]),
  ]);
  const groups = checklist
    ? buildDimensionBoard(user, boardTasks as TaskRow[], personal, filters.dimension ?? "all", today, dimensions)
    : [];
  const board = groups.map(({ id, name, ruleKey, tasks }) => {
    const requested = Number(url.searchParams.get(`show-${id}`));
    const limit = Number.isSafeInteger(requested) && requested > 30 ? requested : 30;
    return { id, name, ruleKey, total: tasks.length, tasks: tasks.slice(0, limit) };
  });
  if (checklist) {
    const shown = new Set(board.flatMap((group) => group.tasks.map((task) => task.id)));
    for (const id of Object.keys(personal)) {
      if (!shown.has(id) && selected?.id !== id) delete personal[id];
    }
  }
  const source = url.searchParams.get("source");
  const overviewParams = (prefix: "sampleOverview" | "orderOverview") => {
    const overviewFilters = { q: url.searchParams.get(`${prefix}Q`)?.trim() || undefined };
    const params = new URLSearchParams({
      page: url.searchParams.get(`${prefix}Page`) ?? "1",
      size: url.searchParams.get(`${prefix}Size`) ?? "20",
    });
    return [overviewFilters, pagingOf(params, 20)] as const;
  };
  return {
    user: {
      id: user.id,
      name: user.name,
      role: user.role,
      orgId: user.orgId,
      orgName: user.orgName,
      isProduct: assistants?.isProduct ?? false,
      assistantIds: assistants?.ids ?? [],
    } satisfies Me,
    assistants,
    canManage,
    tasks: page,
    dimensions,
    orderRules: listOrderRules(user),
    /** 跟单节点待办：与 /orders 共用 order_nodes，完成即同步汇总进度 */
    orderNodes: actionableOrderNodes(user),
    sampleNodes: actionableSampleNodes(user),
    sampleOverview: source === "samples" ? samplesPage(user, ...overviewParams("sampleOverview")) : null,
    orderOverview: source === "orders" ? orderProgressPage(user, ...overviewParams("orderOverview")) : null,
    board,
    personal,
    dimension: filters.dimension ?? "all",
    hideHandled: filters.hideHandled ?? false,
    checklist,
    stats,
    range,
    from,
    to,
    today,
    selected,
    selectedOrgId,
    activity,
    includeArchived,
    status: status ?? "all",
    assignee: assignee ?? "all",
    org: org ?? "",
    organizations: (user.role === "admin" ? listOrganizations(user) : []).map((item) => ({
      id: item.id,
      name: item.name,
      status: String(item.status),
    })) as OrgOption[],
    members: canManage ? taskAssigneeCandidates(user) : [],
    supervised: assistants?.candidates.filter((m) => assistants.ids.includes(m.value)) ?? [],
  };
}

/**
 * 任务写操作：全部转调 app/lib/task-service.server.ts（与 `/api/tasks*` 共用同一份实现）。
 * 页面只负责把 intent 映射到服务函数、并给出成功提示。批量动作逐条调用同一个服务函数，
 * 成功计数 + 失败原因汇总后再反馈——权限、组织边界、状态机仍由任务域把关。
 */
export async function action({ request }: { request: Request }): Promise<ActionResult> {
  const user = requireUserOrRedirect(request);
  const payload = await readPayload(request);
  const intent = String(payload.intent ?? "");
  const taskId = String(payload.taskId ?? "");
  const ids = Array.isArray(payload.ids) ? payload.ids.map(String) : [];

  if (intent === "my-assistants") {
    const error = saveMyAssistants(user, payload);
    return error ? { error } : { ok: true, notice: "我的助理已保存" };
  }

  if (intent.startsWith("bulk-")) {
    if (!ids.length) return { error: "请先选择任务" };
    let succeeded = 0;
    const failures: string[] = [];
    for (const id of ids) {
      const result: ServiceResult<unknown> =
        intent === "bulk-archive" ? archiveTask(user, id) : intent === "bulk-restore" ? restoreTask(user, id) : deleteTask(user, id);
      if (result.ok) succeeded += 1;
      else failures.push(result.message);
    }
    if (!succeeded) return { error: failures[0] ?? "没有可处理的任务" };
    const verb = intent === "bulk-archive" ? "归档" : intent === "bulk-restore" ? "恢复" : "彻底删除";
    return { ok: true, notice: `已${verb} ${succeeded} 个任务${failures.length ? `，${failures.length} 个被跳过` : ""}` };
  }

  const result: ServiceResult<unknown> = (() => {
    switch (intent) {
      case "create":
        return createTaskWithDimensions(user, payload);
      case "dimension-create":
        return saveTaskDimension(user, null, payload);
      case "dimension-update":
        return saveTaskDimension(user, String(payload.dimensionId ?? ""), payload);
      case "dimension-delete":
        return deleteTaskDimension(user, String(payload.dimensionId ?? ""));
      case "personal-task":
        return savePersonalTask(user, taskId, payload);
      case "update":
        return updateTask(user, taskId, payload);
      case "progress":
        return reportProgress(user, taskId, { progress: payload.progress, note: payload.note ?? "" });
      case "submit-review":
        return submitReview(user, taskId, String(payload.note ?? "提交验收"));
      case "approve":
        return approveTask(user, taskId, String(payload.note ?? "验收通过"));
      case "return":
        return returnTask(user, taskId, { note: payload.note });
      case "remind":
        return remindOverdueTask(user, taskId);
      case "archive":
        return archiveTask(user, taskId);
      case "restore":
        return restoreTask(user, taskId);
      case "delete":
        return deleteTask(user, taskId);
      case "comment":
        return addComment(user, taskId, payload);
      case "edit-comment":
        return updateComment(user, taskId, String(payload.commentId ?? ""), payload);
      case "move-dimension":
        return moveTaskDimension(user, taskId, String(payload.dimensionId ?? ""));
      default:
        return { ok: false, code: "UNKNOWN", message: "未知操作", status: 400 };
    }
  })();

  return result.ok ? { ok: true, notice: NOTICE[intent] ?? "操作成功" } : { error: result.message };
}

/* ------------------------------------------------------------------ 页面 */

export default function TasksRoute(): React.ReactElement {
  const data = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const revalidator = useRevalidator();
  const submit = useSubmit();
  const { modal, message } = AntdApp.useApp();
  const list = useListParams();

  const [editForm] = Form.useForm<TaskFormValues>();
  const [reassignForm] = Form.useForm<ReassignFormValues>();
  const [createOpen, setCreateOpen] = useState(false);
  const [assistantForm] = Form.useForm<{ assistantIds: string[] }>();
  const [editingAssistants, setEditingAssistants] = useState<typeof data.assistants>(null);
  const [dimensionsOpen, setDimensionsOpen] = useState(false);
  const [dimensionTarget, setDimensionTarget] = useState<DimensionTarget | null>(null);
  // 编辑 / 改派对象直接存整行数据（与 notes / todos / files 一致）：抽屉能立刻打开并回填，
  // 不必等详情抽屉那条 loader 往返；也避免「详情 + 表单」两个同侧抽屉同时挂在 DOM 上互相压层级。
  // 编辑与改派互斥（同一时刻只有一个非空），抽屉本身也拆成两个，职责单一。
  const [editingTask, setEditingTask] = useState<TaskRow | null>(null);
  const [reassigningTask, setReassigningTask] = useState<TaskRow | null>(null);
  // 企微导入抽屉：它产出的就是任务，所以入口挂在**本页页头**，不再单开一个导航页面
  const [importOpen, setImportOpen] = useState(false);
  const [orderImportOpen, setOrderImportOpen] = useState(false);
  const [sourceParams, setSourceParams] = useSearchParams();
  const taskSource = ["samples", "orders"].includes(sourceParams.get("source") ?? "") ? sourceParams.get("source")! : "tasks";
  const setTaskSource = (source: string) =>
    setSourceParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        if (source === "tasks") next.delete("source");
        else next.set("source", source);
        return next;
      },
      { preventScrollReset: true },
    );
  const [orderTrackingOpen, setOrderTrackingOpen] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<React.Key[]>([]);

  const { error } = useCrudFeedback(actionData, () => {
    setEditingAssistants(null);
    setCreateOpen(false);
    setEditingTask(null);
    setReassigningTask(null);
    setSelectedKeys([]);
  });

  const me = data.user;
  const canManage = data.canManage;
  const isAdmin = me.role === "admin";
  const busy = navigation.state !== "idle" || revalidator.state !== "idle";

  const keyword = list.get("q");

  // 搜索、筛选、排序、分页都在服务端：这里只渲染 loader 给的那一页，**不再在浏览器里过滤或排序**
  const rows = data.tasks.rows;

  /**
   * 勾选只作用于**当前这一页**：分页之后客户端手里没有别的页的行，跨页勾选会让
   * 「批量归档选中的 3 个任务」这类动作失去判断依据（哪些已归档、哪些还在当前视图里）。
   * 于是列表参数一变就清空勾选；打开详情抽屉的 `?task=` 不是列表参数，不参与这个签名。
   */
  const listSignature = [
    "q",
    "status",
    "assignee",
    "org",
    "archived",
    "range",
    "from",
    "to",
    "page",
    "size",
    "sort",
    "order",
    "dimension",
    "hideHandled",
    "view",
  ]
    .map((key) => list.get(key))
    .join("|");
  useEffect(() => setSelectedKeys((current) => (current.length ? [] : current)), [listSignature]);
  const selectedRows = useMemo(() => rows.filter((task) => selectedKeys.includes(task.id)), [rows, selectedKeys]);
  const archivedSelection = selectedRows.length > 0 && selectedRows.every((task) => Boolean(task.archivedAt));
  const activeSelection = selectedRows.filter((task) => !task.archivedAt);

  const post = useCallback(
    (payload: Record<string, unknown>): void => {
      submit(payload as Parameters<typeof submit>[0], { method: "post", encType: "application/json" });
    },
    [submit],
  );

  const closeDetail = (): void => list.patch({ task: null });

  /**
   * 打开企微导入抽屉前先收起别的右侧抽屉（详情 / 编辑 / 改派）：
   * 同一时刻只挂一个右侧浮层，层级才可预期（见 CODE_STYLE §10.7 第 2 条）。
   */
  const openImport = (): void => {
    setEditingTask(null);
    setReassigningTask(null);
    if (list.get("task")) list.patch({ task: null });
    setImportOpen(true);
  };
  const openOrderImport = (): void => {
    setEditingTask(null);
    setReassigningTask(null);
    if (list.get("task")) list.patch({ task: null });
    setOrderImportOpen(true);
  };
  const filtered = Boolean(
    keyword ||
    data.status !== "all" ||
    data.assignee !== "all" ||
    data.org ||
    data.includeArchived ||
    data.range !== "all" ||
    data.dimension !== "all" ||
    data.hideHandled,
  );
  const activeOrganizations = data.organizations.filter((org) => org.status === "active");
  /**
   * 编辑抽屉「所属组织」的候选：启用中的组织都可选，但**任务当前所属的组织**无论状态都要列进去——
   * 组织一旦解散，编辑这条任务时下拉里必须还能看到当前值（服务端只在「改到别的组织」时才校验组织是否启用）。
   */
  const editableOrganizations = useMemo(() => {
    const options = data.organizations.map((org) => ({
      value: org.id,
      label: org.status === "archived" ? `${org.name}（已解散）` : org.name,
    }));
    const current = editingTask?.orgId;
    if (current && !options.some((option) => option.value === current)) {
      options.unshift({ value: current, label: `${editingTask?.orgName ?? "当前组织"}（已解散）` });
    }
    return options;
  }, [data.organizations, editingTask]);

  const selectedTask = data.selected;
  const dimensionOptions = data.dimensions.map((item) => ({ value: item.id, label: item.name }));
  // 维度配色按列表顺序分配，「未分类」固定灰色；卡片标题与任务行内的维度标签共用同一份
  const dimensionToneById = useMemo(() => dimensionTones(data.dimensions.map((item) => item.id)), [data.dimensions]);

  const personalControls = (task: TaskRow): React.ReactElement => (
    <PersonalTaskControls
      task={task}
      state={data.personal[task.id]}
      dimensions={data.dimensions}
      tones={dimensionToneById}
      onEdit={setDimensionTarget}
    />
  );
  // 改派的负责人候选：管理员按「任务所属组织」过滤（负责人必须属于任务所在组织）。
  // 用编辑 / 改派对象自己的 orgId，而不是详情那条记录的 orgId——抽屉一打开就是正确名单，不必等 loader。
  const formOrgId = editingTask?.orgId ?? reassigningTask?.orgId ?? data.selectedOrgId;
  const taskMembers = isAdmin ? data.members.filter((member) => member.role === "admin" || member.orgId === formOrgId) : data.members;

  const openEdit = (task: TaskRow): void => setEditingTask(task);
  const openReassign = (task: TaskRow): void => setReassigningTask(task);

  return (
    <Flex vertical gap="middle" className="page-stack">
      <PageHeader
        title="任务进展"
        eyebrow="TASKS"
        description={
          canManage
            ? "查看权限范围内的组织任务，可切换优先级排序。"
            : data.supervised.length
              ? "可查看独享助理的非私密任务。共享助理的任务仅显示本人发布或负责的部分。"
              : "仅显示本组织内我发布或当前负责的任务，默认高优先级在前。"
        }
        help="普通成员可查看本人发布或负责的任务。产品员还可查看独享助理负责的非私密任务。组织管理者可查看本组织非私密任务，私密任务仅发布人、负责人与全局管理员可见。普通成员默认按 P0 → P1 → P2 排序，同优先级最近更新在前。负责人只能汇报本人任务的进度，进度到 100% 后由发布任务的经理或产品员通过或退回验收，管理员只作应急兜底。时间范围按最近更新时间筛选，统计与当前列表一致。企微导入的目标组织默认跟随下面的组织筛选器。"
        extra={
          <>
            <Button icon={<ProfileOutlined />} onClick={() => setOrderTrackingOpen(true)}>
              导入跟单表
            </Button>
            <Button icon={<FileExcelOutlined />} onClick={openOrderImport}>
              导入订单节点
            </Button>
            <Button icon={<ImportOutlined />} onClick={openImport}>
              从企微导入
            </Button>
            <Button icon={<SettingOutlined />} onClick={() => setDimensionsOpen(true)}>
              管理维度
            </Button>
            {data.assistants && (
              <Button icon={<UserSwitchOutlined />} onClick={() => setEditingAssistants(data.assistants)}>
                我的助理（{data.supervised.length}）
              </Button>
            )}
            <Tooltip title="刷新任务">
              <Button icon={<ReloadOutlined />} aria-label="刷新任务" onClick={() => revalidator.revalidate()} loading={busy} />
            </Tooltip>
            <Button
              color="primary"
              variant="solid"
              icon={<PlusOutlined />}
              onClick={() => {
                if (data.assistants) void revalidator.revalidate();
                setCreateOpen(true);
              }}
            >
              新建任务
            </Button>
          </>
        }
      />

      {error ? <Alert type="error" showIcon title={error} /> : null}
      {list.get("task") && !selectedTask ? <Alert type="warning" showIcon title="该任务不存在，或你没有查看权限" /> : null}
      {editingAssistants && editingAssistants.orgId === me.orgId && data.assistants && (
        <FormDrawer
          open
          title={me.orgName + " · 我的助理"}
          form={assistantForm}
          formKey={editingAssistants.orgId}
          submitting={busy}
          error={error}
          okText="保存名单"
          initialValues={{ assistantIds: editingAssistants.ids }}
          onCancel={() => setEditingAssistants(null)}
          onFinish={(values) =>
            post({
              intent: "my-assistants",
              orgId: editingAssistants.orgId,
              previous: editingAssistants.ids,
              assistantIds: values.assistantIds ?? [],
            })
          }
        >
          <Form.Item name="assistantIds" label="我的助理" extra="可搜索本组织普通成员。移除后，已发布任务保留原负责人和进度。">
            <Select
              mode="multiple"
              allowClear
              showSearch={{ optionFilterProp: "label" }}
              placeholder="按姓名或账号搜索，可留空"
              options={data.assistants.candidates}
            />
          </Form.Item>
          <Form.Item noStyle shouldUpdate>
            {() => {
              const chosen = assistantForm.getFieldValue("assistantIds") ?? [];
              const changes = data.assistants?.candidates.filter(
                (m) => chosen.includes(m.value) !== editingAssistants.ids.includes(m.value),
              );
              return (
                <Flex gap="small" wrap>
                  {changes?.map((m) => (
                    <Tag key={m.value} color={chosen.includes(m.value) ? "green" : "orange"}>
                      {chosen.includes(m.value) ? "新增" : "移除"} {m.label}
                    </Tag>
                  ))}
                </Flex>
              );
            }}
          </Form.Item>
        </FormDrawer>
      )}
      {data.supervised.length > 0 && (
        <Flex align="center" gap="small" wrap>
          <Typography.Text type="secondary">我的助理</Typography.Text>
          {data.supervised.map((m) => (
            <Button
              key={m.value}
              size="small"
              onClick={() => list.patch({ source: null, assignee: data.assignee === m.value ? null : m.value })}
              type={data.assignee === m.value ? "primary" : "default"}
            >
              {m.label}
            </Button>
          ))}
        </Flex>
      )}

      <Tabs
        activeKey={taskSource}
        onChange={setTaskSource}
        items={[
          { key: "tasks", label: "日常任务" },
          { key: "samples", label: `样品跟进（${data.sampleNodes.length}${data.sampleNodes.length === 20 ? "+" : ""}）` },
          { key: "orders", label: `跟单跟进（${data.orderNodes.length}${data.orderNodes.length === 20 ? "+" : ""}）` },
        ]}
      />
      {taskSource === "samples" ? (
        <Flex vertical gap="middle">
          <SampleNodeInbox nodes={data.sampleNodes} />
          {data.sampleOverview && <SampleProgressOverview page={data.sampleOverview} />}
        </Flex>
      ) : taskSource === "orders" ? (
        <Flex vertical gap="middle">
          <OrderNodeInbox nodes={data.orderNodes} />
          {data.orderOverview && <OrderProgressOverview page={data.orderOverview} />}
        </Flex>
      ) : (
        <Flex vertical gap="middle">
          <TableToolbar>
            {/* 筛选分两行：第一行是常用的搜索与范围，第二行是排序、视图开关与重置 */}
            <Flex vertical gap="small" className="task-filters">
              <Flex align="center" gap="small" wrap>
                <Input.Search
                  allowClear
                  placeholder="搜索任务或负责人"
                  style={{ width: 240 }}
                  key={keyword}
                  defaultValue={keyword}
                  loading={busy}
                  onSearch={(value) => list.patch({ q: value.trim() })}
                />
                <Select
                  aria-label="任务维度"
                  value={data.dimension}
                  style={{ width: 170 }}
                  showSearch={{ optionFilterProp: "label" }}
                  options={[
                    { value: "all", label: "全部维度" },
                    { value: "unclassified", label: "未分类" },
                    ...dimensionOptions,
                    ...(!["all", "unclassified"].includes(data.dimension) &&
                    !dimensionOptions.some((option) => option.value === data.dimension)
                      ? [{ value: data.dimension, label: "维度不存在或已删除" }]
                      : []),
                    { value: "__new__", label: "+ 新建维度" },
                  ]}
                  onChange={(value: string) =>
                    value === "__new__" ? setDimensionsOpen(true) : list.patch({ dimension: value === "all" ? null : value })
                  }
                />
                <Select
                  value={data.status}
                  options={STATUS_OPTIONS}
                  style={{ width: 120 }}
                  onChange={(value: string) => list.patch({ status: value === "all" ? null : value })}
                />
                <Select
                  value={data.assignee}
                  style={{ width: 160 }}
                  options={[
                    { value: "all", label: "全部负责人" },
                    { value: "mine", label: "我负责的" },
                    ...data.supervised,
                    { value: "unassigned", label: "未分配" },
                    ...data.members
                      .filter((member) => canManage && member.isActive && !me.assistantIds.includes(member.id))
                      .map((member) => ({ value: member.id, label: memberLabel(member) })),
                  ]}
                  onChange={(value: string) => list.patch({ assignee: value === "all" ? null : value })}
                />
                {canManage ? (
                  <Select
                    aria-label="更新时间范围"
                    value={data.range}
                    options={[
                      { value: "all", label: "全部时间" },
                      { value: "week", label: "最近 7 天" },
                      { value: "month", label: "最近 30 天" },
                      { value: "custom", label: "自定义范围" },
                    ]}
                    style={{ width: 140 }}
                    onChange={(value: string) => list.patch({ range: value === "all" ? null : value, from: null, to: null })}
                  />
                ) : null}
                {canManage && data.range === "custom" ? (
                  <DatePicker.RangePicker
                    value={data.from && data.to ? [dayjs(data.from), dayjs(data.to)] : null}
                    style={{ maxWidth: "100%" }}
                    onChange={(values) =>
                      list.patch({ from: values?.[0]?.format("YYYY-MM-DD") ?? null, to: values?.[1]?.format("YYYY-MM-DD") ?? null })
                    }
                  />
                ) : null}
                {isAdmin ? (
                  <Select
                    value={data.org || "all"}
                    style={{ width: 160 }}
                    options={[
                      { value: "all", label: "全部组织" },
                      ...data.organizations.map((org) => ({
                        value: org.id,
                        label: org.status === "archived" ? `${org.name}（已解散）` : org.name,
                      })),
                    ]}
                    onChange={(value: string) => list.patch({ org: value === "all" ? null : value })}
                  />
                ) : null}
              </Flex>
              <Flex align="center" gap="middle" wrap>
                <Select
                  aria-label="任务排序"
                  value={`${data.tasks.sort.key}:${data.tasks.sort.direction}`}
                  style={{ width: 200 }}
                  options={[
                    { value: "priority:asc", label: "优先级：高优先在前" },
                    { value: "priority:desc", label: "优先级：低优先在前" },
                    { value: "updatedAt:desc", label: "更新时间：最近在前" },
                    { value: "updatedAt:asc", label: "更新时间：最早在前" },
                    { value: "dueDate:asc", label: "截止日期：最近在前" },
                    { value: "dueDate:desc", label: "截止日期：最晚在前" },
                    { value: "title:asc", label: "任务标题：升序" },
                    { value: "title:desc", label: "任务标题：降序" },
                    { value: "progress:asc", label: "进度：升序" },
                    { value: "progress:desc", label: "进度：降序" },
                  ]}
                  onChange={(value: string) => {
                    const [sort, order] = value.split(":");
                    list.patch({ sort: sort ?? null, order: order ?? null });
                  }}
                />
                <Flex align="center" gap="middle" wrap className="task-toolbar-switches">
                  <Flex align="center" gap={6}>
                    <Switch
                      aria-label="隐藏本人已处理"
                      size="small"
                      checked={data.hideHandled}
                      onChange={(checked) => list.patch({ hideHandled: checked ? "1" : null })}
                    />
                    <Typography.Text type="secondary">隐藏已处理</Typography.Text>
                  </Flex>
                  <Flex align="center" gap={6}>
                    <Switch
                      aria-label="维度看板视图"
                      size="small"
                      checked={data.checklist}
                      onChange={(checked) => list.patch({ view: checked ? "checklist" : null })}
                    />
                    <Typography.Text type="secondary">维度看板</Typography.Text>
                  </Flex>
                  {canManage ? (
                    <Flex align="center" gap={6}>
                      <Switch
                        aria-label="显示归档"
                        size="small"
                        checked={data.includeArchived}
                        onChange={(checked) => list.patch({ archived: checked ? "1" : null })}
                      />
                      <Typography.Text type="secondary">显示归档</Typography.Text>
                    </Flex>
                  ) : null}
                </Flex>
                {filtered || list.get("sort") || list.get("order") ? (
                  <Button color="default" variant="text" size="small" onClick={() => list.reset()}>
                    重置筛选
                  </Button>
                ) : null}
                <Typography.Text type="secondary" className="task-filter-count">
                  共 {data.tasks.total} 个任务{filtered ? "（已筛选）" : ""}
                </Typography.Text>
              </Flex>
            </Flex>
          </TableToolbar>

          <Card variant="outlined" size="small" className="task-overview">
            <Flex align="center" justify="space-between" gap="middle" wrap>
              <div className="task-metrics">
                {canManage ? (
                  <>
                    {/* 统计由服务端按同一套筛选条件算（页面手里只有一页，数 rows 会随翻页变化） */}
                    <TaskMetric label="任务总数" value={data.stats.total} unit="个" />
                    <TaskMetric
                      label="完成率"
                      value={data.stats.total ? Math.round((data.stats.completed / data.stats.total) * 100) : 0}
                      unit="%"
                    />
                    <TaskMetric label="待验收" value={data.stats.pendingReview} unit="个" />
                    <TaskMetric label="已逾期" value={data.stats.overdue} unit="个" tone="danger" />
                  </>
                ) : null}
                <TaskMetric label="我的处理" value={`已处理 ${data.stats.handled} / ${data.stats.total}`} />
              </div>
              <Typography.Text type="secondary" className="task-overview-note">
                仅本人 · 进度另行汇报{data.checklist && data.dimensions.length ? " · 拖动任务可移动维度" : ""}
              </Typography.Text>
            </Flex>
          </Card>

          {canManage ? (
            <SelectionAlert count={selectedKeys.length} noun="个任务" onClear={() => setSelectedKeys([])}>
              {activeSelection.length ? (
                <Button
                  size="small"
                  onClick={() =>
                    confirmAction(modal, {
                      title: `归档选中的 ${activeSelection.length} 个任务？`,
                      content: "归档后从默认列表隐藏，可随时恢复。",
                      okText: "批量归档",
                      onOk: () => post({ intent: "bulk-archive", ids: activeSelection.map((task) => task.id) }),
                    })
                  }
                >
                  批量归档
                </Button>
              ) : null}
              {archivedSelection ? (
                <>
                  <Button size="small" onClick={() => post({ intent: "bulk-restore", ids: selectedKeys })}>
                    批量恢复
                  </Button>
                  <Button
                    size="small"
                    color="danger"
                    variant="outlined"
                    onClick={() =>
                      confirmDanger(modal, {
                        title: `彻底删除选中的 ${selectedKeys.length} 个任务？`,
                        content: "删除后连同评论与进度记录一并移除，无法恢复。",
                        okText: "批量删除",
                        onOk: () => post({ intent: "bulk-delete", ids: selectedKeys }),
                      })
                    }
                  >
                    批量删除
                  </Button>
                </>
              ) : null}
            </SelectionAlert>
          ) : null}

          {data.checklist ? (
            data.board.length ? (
              <TaskBoard data={data} busy={busy} onEdit={setDimensionTarget} post={post} dimensionToneById={dimensionToneById} />
            ) : (
              <Card variant="outlined">
                <Empty description="没有符合条件的任务" />
              </Card>
            )
          ) : (
            <TaskTable
              data={data}
              busy={busy}
              filtered={filtered}
              selectedKeys={selectedKeys}
              setSelectedKeys={setSelectedKeys}
              openEdit={setEditingTask}
              openReassign={setReassigningTask}
              setDimensionTarget={setDimensionTarget}
              post={post}
              dimensionToneById={dimensionToneById}
            />
          )}
        </Flex>
      )}

      {/* 表单抽屉（编辑 / 改派）开着时不挂详情抽屉：两个同侧抽屉叠在一起会互相盖住，也让层级变得不可预期 */}
      {selectedTask && !editingAssistants && !editingTask && !reassigningTask && !importOpen && !orderImportOpen && !dimensionsOpen ? (
        <TaskDetailDrawer
          task={selectedTask}
          activity={data.activity}
          me={me}
          canManage={canManage}
          showOrg={isAdmin}
          busy={busy}
          onClose={closeDetail}
          onEdit={() => openEdit(selectedTask)}
          onReassign={() => openReassign(selectedTask)}
          onPost={post}
          personalControls={personalControls(selectedTask)}
        />
      ) : null}
      <TaskDimensionManager open={dimensionsOpen} onClose={() => setDimensionsOpen(false)} dimensions={data.dimensions} />
      {dimensionTarget && (
        <TaskDimensionEditor
          key={dimensionTarget.id}
          task={dimensionTarget}
          dimensions={data.dimensions}
          state={data.personal[dimensionTarget.id]}
          onClose={() => setDimensionTarget(null)}
        />
      )}

      <CreateTaskDrawer data={data} open={createOpen} busy={busy} error={error} onClose={() => setCreateOpen(false)} post={post} />

      <FormDrawer
        open={editingTask !== null}
        title="编辑任务"
        form={editForm}
        submitting={busy}
        error={error}
        width={680}
        formKey={editingTask?.id ?? "none"}
        // 字段集与列表的列一一对应（D-47）：标题/说明/优先级/截止日期/所属组织/负责人/私密 都能在这里改，
        // 状态与进度由下面的「状态与进度」面板负责（它们是动作驱动的，不是自由字段）。
        initialValues={{
          title: editingTask?.title ?? "",
          description: editingTask?.description ?? "",
          priority: editingTask?.priority ?? "P1",
          dueDate: editingTask?.dueDate ? dayjs(editingTask.dueDate) : null,
          isPrivate: Boolean(editingTask?.isPrivate),
          ownerId: editingTask?.ownerId ?? "",
          orgId: editingTask?.orgId ?? "",
        }}
        onCancel={() => setEditingTask(null)}
        onFinish={(values) => {
          if (!editingTask) return;
          const title = values.title?.trim();
          if (!title) return;
          post({
            intent: "update",
            taskId: editingTask.id,
            title,
            description: values.description ?? "",
            priority: values.priority ?? editingTask.priority,
            dueDate: values.dueDate ? values.dueDate.format("YYYY-MM-DD") : null,
            ...(canManage && canReassignTask(me, editingTask, me.assistantIds)
              ? { isPrivate: Boolean(values.isPrivate), ownerId: values.ownerId || "unassigned" }
              : {}),
            // 所属组织：与列表的「组织」列对应，只有管理员能改（组织管理者提交了服务端也会拒）
            ...(isAdmin ? { orgId: values.orgId ?? "" } : {}),
          });
        }}
        afterForm={editingTask ? <TaskProgressPanel task={editingTask} me={me} busy={busy} onPost={post} /> : null}
      >
        <Form.Item name="title" label="任务标题" rules={[{ required: true, message: "请输入任务标题" }]}>
          <Input maxLength={120} />
        </Form.Item>
        <Form.Item name="description" label="任务说明">
          <Input.TextArea rows={3} maxLength={500} showCount />
        </Form.Item>
        <Flex gap="middle" wrap>
          <Form.Item name="priority" label="优先级" style={{ minWidth: 160, flex: 1 }}>
            <Select options={PRIORITY_OPTIONS} />
          </Form.Item>
          <Form.Item name="dueDate" label="截止日期" style={{ minWidth: 160, flex: 1 }}>
            <DatePicker format="YYYY-MM-DD" style={{ width: "100%" }} allowClear placeholder="未设置" />
          </Form.Item>
        </Flex>
        {isAdmin ? (
          <Form.Item
            name="orgId"
            label="所属组织"
            rules={[{ required: true, message: "请选择任务所属组织" }]}
            tooltip="只有管理员能改所属组织；换组织后负责人必须属于新组织，原组织的成员将不再看到该任务"
          >
            <Select options={editableOrganizations} />
          </Form.Item>
        ) : null}
        {canManage && editingTask && canReassignTask(me, editingTask, me.assistantIds) ? (
          <Form.Item name="ownerId" label="负责人" tooltip="直接改负责人等同于「改派」：会写入协作时间线，并通知原负责人与新负责人">
            <Select
              placeholder="未分配"
              showSearch={{ optionFilterProp: "label" }}
              options={[
                { value: "", label: "未分配" },
                ...taskMembers
                  // 已停用/已离开本组织的现任负责人也要显示出来，否则下拉里看不到当前值
                  .filter((member) => member.isActive || member.id === editingTask?.ownerId)
                  .map((member) => ({ value: member.id, label: memberLabel(member) })),
              ]}
            />
          </Form.Item>
        ) : null}
        {canManage && editingTask && canReassignTask(me, editingTask, me.assistantIds) ? (
          <Form.Item
            name="isPrivate"
            label="私密任务"
            valuePropName="checked"
            tooltip="私密任务仅发布人、负责人与全局管理员可见；改这两项只限发布人或管理员"
          >
            <Checkbox>仅发布人、负责人与全局管理员可见</Checkbox>
          </Form.Item>
        ) : null}
        {editingTask ? (
          <Descriptions
            size="small"
            column={2}
            items={[
              { key: "created", label: "创建时间", children: dayjs(editingTask.createdAt).format("YYYY-MM-DD HH:mm") },
              { key: "publisher", label: "发布人", children: editingTask.publisher },
              { key: "updated", label: "最近更新", children: dayjs(editingTask.updatedAt).format("YYYY-MM-DD HH:mm") },
            ]}
          />
        ) : null}
      </FormDrawer>

      {/* 改派单独一个抽屉：只改负责人，和服务端 updateTask 的「按 key 是否存在决定改不改 owner_id」一一对应 */}
      <FormDrawer
        open={reassigningTask !== null}
        title="改派负责人"
        okText="确认改派"
        form={reassignForm}
        submitting={busy}
        error={error}
        width={480}
        formKey={reassigningTask?.id ?? "none"}
        initialValues={{ ownerId: reassigningTask?.ownerId ?? "" }}
        onCancel={() => setReassigningTask(null)}
        onFinish={(values) => {
          if (!reassigningTask) return;
          // 只提交 ownerId：标题 / 说明 / 优先级 / 私密等字段由服务端回落到当前值，不会被这条请求改掉
          post({ intent: "update", taskId: reassigningTask.id, ownerId: values.ownerId || "unassigned" });
        }}
      >
        <Form.Item name="ownerId" label="负责人（改派会通知原负责人与新负责人）">
          <Select
            showSearch={{ optionFilterProp: "label" }}
            options={
              canManage
                ? [
                    { value: "", label: "未分配" },
                    ...taskMembers.filter((member) => member.isActive).map((member) => ({ value: member.id, label: memberLabel(member) })),
                  ]
                : data.supervised
            }
          />
        </Form.Item>
      </FormDrawer>

      {/*
        企微导入：写进的是任务，入口就在本页页头（不再单独占一个导航页面）。
        目标组织默认跟随页面上的组织筛选器（D-28 的接缝）；负责人候选与「新建任务」共用同一份 loader 名单；
        导入成功后关抽屉 + 提示 + revalidate，新任务当场出现在下面的列表里。
      */}
      <Suspense fallback={<span role="status">正在加载导入工具…</span>}>
        {importOpen && (
          <WecomImportDrawer
            open={importOpen}
            role={me.role}
            selfId={me.id}
            members={data.members}
            organizations={isAdmin ? activeOrganizations.map((org) => ({ id: org.id, name: org.name })) : []}
            defaultOrgId={isAdmin ? data.org || activeOrganizations.at(0)?.id || "" : ""}
            onClose={() => setImportOpen(false)}
            onImported={(created, skipped) => {
              setImportOpen(false);
              void message.success(`已从企微导入 ${created} 条任务${skipped ? `，跳过 ${skipped} 条疑似重复` : ""}`);
              void revalidator.revalidate();
            }}
          />
        )}

        {orderImportOpen && (
          <OrderImportDrawer
            open={orderImportOpen}
            onClose={() => setOrderImportOpen(false)}
            isAdmin={isAdmin}
            organizations={isAdmin ? activeOrganizations.map((org) => ({ id: org.id, name: org.name })) : []}
            rules={data.orderRules}
            onImported={() => void revalidator.revalidate()}
          />
        )}

        {orderTrackingOpen && (
          <OrderTrackingImportDrawer
            open={orderTrackingOpen}
            onClose={() => setOrderTrackingOpen(false)}
            isAdmin={isAdmin}
            organizations={isAdmin ? activeOrganizations.map((org) => ({ id: org.id, name: org.name })) : []}
            onImported={() => void revalidator.revalidate()}
          />
        )}
      </Suspense>
    </Flex>
  );
}

type TasksData = ReturnType<typeof useLoaderData<typeof loader>>;

type BoardItemProps = {
  task: TaskRow;
  label: string;
  canReport: boolean;
  dragging: boolean;
  disabled: boolean;
  onOpen: (id: string) => void;
  onEdit: (task: DimensionTarget) => void;
  onDrag: (id: string | null) => void;
  state: TasksData["personal"][string] | undefined;
  dimensions: TasksData["dimensions"];
  tones: ReturnType<typeof dimensionTones>;
};

// 加载更多会反序列化整批记录。只比较卡片实际展示的内容，维度配色由其顺序决定。
function sameBoardItem(prev: BoardItemProps, next: BoardItemProps): boolean {
  const a = prev.task;
  const b = next.task;
  const prevIds = prev.state?.dimensionIds ?? [];
  const nextIds = next.state?.dimensionIds ?? [];
  return (
    prev.label === next.label &&
    prev.canReport === next.canReport &&
    prev.dragging === next.dragging &&
    prev.disabled === next.disabled &&
    prev.onOpen === next.onOpen &&
    prev.onEdit === next.onEdit &&
    prev.onDrag === next.onDrag &&
    a.id === b.id &&
    a.title === b.title &&
    a.description === b.description &&
    a.orderKey === b.orderKey &&
    a.priority === b.priority &&
    a.status === b.status &&
    a.progress === b.progress &&
    a.ownerName === b.ownerName &&
    a.publisher === b.publisher &&
    a.dueDate === b.dueDate &&
    prev.state?.handled === next.state?.handled &&
    prevIds.length === nextIds.length &&
    prevIds.every((id, i) => id === nextIds[i]) &&
    prev.dimensions.length === next.dimensions.length &&
    prev.dimensions.every((item, i) => item.id === next.dimensions[i]?.id && item.name === next.dimensions[i]?.name)
  );
}

const TaskBoardItem = memo(function TaskBoardItem({
  task,
  label,
  dragging,
  canReport,
  disabled,
  onOpen,
  onEdit,
  onDrag,
  dimensions,
  state,
  tones,
}: BoardItemProps) {
  const dateLine = useMemo(() => {
    if (!task.orderKey) return "";
    const orderDates = orderDatesFromDescription(task.description);
    return [
      orderDates.customerDue ? `客户交期 ${orderDates.customerDue}` : "",
      orderDates.factoryDue ? `工厂交期 ${orderDates.factoryDue}` : "",
    ]
      .filter(Boolean)
      .join(" · ");
  }, [task.orderKey, task.description]);
  return (
    <div
      className={`task-board-item${dragging ? " is-dragging" : ""}`}
      draggable={dimensions.length > 0}
      onDragStart={(event) => {
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData(TASK_DRAG_TYPE, task.id);
        onDrag(task.id);
      }}
      onDragEnd={() => onDrag(null)}
    >
      <Flex align="flex-start" justify="space-between" gap="small">
        <Button color="primary" variant="link" className="task-board-title" onClick={() => onOpen(task.id)}>
          {label}
        </Button>
        <IconActionButton
          label={canReport ? "汇报进度" : "查看详情"}
          icon={canReport ? <RiseOutlined /> : <EyeOutlined />}
          onClick={() => onOpen(task.id)}
          disabled={disabled}
        />
      </Flex>
      <div className="task-board-controls">
        <PersonalTaskControls task={task} state={state} dimensions={dimensions} tones={tones} onEdit={onEdit} />
      </div>
      <Space wrap size={8}>
        <Tag color={PRIORITY_COLOR[task.priority] ?? "default"} variant="filled">
          {task.priority}
        </Tag>
        <TaskStatusTag status={task.status} />
        <Typography.Text type="secondary" className="task-board-meta">
          进度 {task.progress}% · {task.ownerName ?? "未分配"} · 发布人 {task.publisher}
          {task.dueDate ? ` · ${task.dueDate}` : ""}
        </Typography.Text>
      </Space>
      {dateLine ? (
        <Typography.Text type="secondary" className="task-board-meta">
          {dateLine}
        </Typography.Text>
      ) : null}
    </div>
  );
}, sameBoardItem);

const TaskBoard = memo(function TaskBoard({
  data,
  busy,
  onEdit,
  post,
  dimensionToneById,
}: {
  data: TasksData;
  busy: boolean;
  onEdit: (task: DimensionTarget) => void;
  post: TaskSubmit;
  dimensionToneById: ReturnType<typeof dimensionTones>;
}) {
  const list = useListParams();
  const navigate = useNavigate();
  const navigation = useNavigation();
  const writing = Boolean(navigation.formMethod && navigation.formMethod !== "GET");
  // 维度看板拖拽：draggingTaskId 标记正在拖的任务，dropTargetId 给目标卡片加高亮
  const [draggingTaskId, setDraggingTaskId] = useState<string | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);
  const onDrag = useCallback((id: string | null) => {
    setDraggingTaskId(id);
    setDropTargetId(null);
  }, []);
  // 点击时读取最新的展开数量，避免每次加载都给已有卡片传递新回调。
  const openDetail = useCallback(
    (id: string) => {
      const params = new URLSearchParams(window.location.search);
      params.set("task", id);
      void navigate({ search: params.toString() }, { replace: true, preventScrollReset: true });
    },
    [navigate],
  );
  /**
   * 拖到另一张维度卡 = 移动到该维度：服务端会清空本人其它维度只保留目标。
   * 已经只属于这一格时不发请求，避免同卡内误拖产生无意义写入。
   */
  const moveTaskToDimension = (taskId: string, dimensionId: string): void => {
    const state = data.personal[taskId];
    if (state?.dimensionIds.length === 1 && state.dimensionIds[0] === dimensionId) return;
    post({ intent: "move-dimension", taskId, dimensionId });
  };
  // 看板里同一合同多工厂的订单任务按合同号归组、组内按工厂分行；单工厂与手动任务平铺
  const boardSections = useMemo(
    () =>
      data.board.map((group) => {
        const orderGroups = new Map<string, TaskRow[]>();
        const manualTasks: TaskRow[] = [];
        for (const task of group.tasks as TaskRow[]) {
          if (!task.orderKey) {
            manualTasks.push(task);
            continue;
          }
          const contract = task.orderKey.includes("|") ? task.orderKey.slice(0, task.orderKey.lastIndexOf("|")) : task.orderKey;
          const bucket = orderGroups.get(contract);
          if (bucket) bucket.push(task);
          else orderGroups.set(contract, [task]);
        }
        const grouped: Array<{ contract: string; tasks: TaskRow[] }> = [];
        for (const [contract, tasks] of orderGroups) {
          if (tasks.length > 1) grouped.push({ contract, tasks });
          else manualTasks.push(...tasks);
        }
        return { group, orderGroups: grouped, manualTasks };
      }),
    [data.board],
  );
  const renderBoardTask = (task: TaskRow, label?: string) => (
    <TaskBoardItem
      key={task.id}
      task={task}
      label={label ?? task.title}
      canReport={task.ownerId === data.user.id && !task.archivedAt && !["completed", "pending_review"].includes(task.status)}
      dragging={draggingTaskId === task.id}
      disabled={writing}
      onDrag={onDrag}
      onOpen={openDetail}
      onEdit={onEdit}
      state={data.personal[task.id]}
      dimensions={data.dimensions}
      tones={dimensionToneById}
    />
  );
  return (
    <div className="task-board">
      {boardSections.map(({ group, orderGroups, manualTasks }) => {
        const tone = dimensionToneById[group.id];
        const droppable = group.id !== "unclassified";
        return (
          <Card
            key={group.id}
            variant="outlined"
            className={`task-board-card${dropTargetId === group.id ? " is-drop-target" : ""}`}
            styles={{ body: { padding: 0, display: "flex", flexDirection: "column", flex: 1, minHeight: 0 } }}
            // 拖到维度卡 = 移动；「未分类」不是真实维度，不作为落点
            onDragOver={(event) => {
              if (!droppable || !draggingTaskId) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = "move";
              if (dropTargetId !== group.id) setDropTargetId(group.id);
            }}
            onDragLeave={(event) => {
              if (!(event.currentTarget as HTMLElement).contains(event.relatedTarget as Node | null)) setDropTargetId(null);
            }}
            onDrop={(event) => {
              event.preventDefault();
              const taskId = event.dataTransfer.getData(TASK_DRAG_TYPE) || draggingTaskId;
              setDraggingTaskId(null);
              setDropTargetId(null);
              if (droppable && taskId) moveTaskToDimension(taskId, group.id);
            }}
          >
            <div className="task-board-head">
              <span className="task-board-dimension" style={tone ?? {}}>
                {group.name}
              </span>
              <span className="task-board-count">{group.total}</span>
            </div>
            <div className="task-board-body">
              {orderGroups.length || manualTasks.length ? (
                <>
                  {orderGroups.map(({ contract, tasks }) => (
                    <div className="task-board-contract-group" key={contract}>
                      <div className="task-board-contract-head">
                        <span className="task-board-contract-name">{contract}</span>
                        <span className="task-board-count">{tasks.length}</span>
                      </div>
                      <div className="task-board-contract-items">
                        {tasks.map((task) => renderBoardTask(task, `${contract} ${task.orderFactory ?? ""}`.trim()))}
                      </div>
                    </div>
                  ))}
                  {manualTasks.map((task) => renderBoardTask(task))}
                  {group.total > group.tasks.length ? (
                    <Button
                      type="link"
                      size="small"
                      disabled={busy}
                      onClick={() => {
                        const next = new URLSearchParams(list.params);
                        next.set(`show-${group.id}`, String(group.tasks.length + 30));
                        void navigate({ search: next.toString() }, { replace: true, preventScrollReset: true });
                      }}
                    >
                      加载更多（剩余 {group.total - group.tasks.length}）
                    </Button>
                  ) : null}
                </>
              ) : (
                <div className="task-board-empty">
                  <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有任务" />
                </div>
              )}
            </div>
          </Card>
        );
      })}
    </div>
  );
});
type TaskSubmit = (payload: Record<string, unknown>) => void;

const TaskTable = memo(function TaskTable({
  data,
  busy,
  filtered,
  selectedKeys,
  setSelectedKeys,
  openEdit,
  openReassign,
  setDimensionTarget,
  post,
  dimensionToneById,
}: {
  data: TasksData;
  busy: boolean;
  filtered: boolean;
  selectedKeys: React.Key[];
  setSelectedKeys: (keys: React.Key[]) => void;
  openEdit: (task: TaskRow) => void;
  openReassign: (task: TaskRow) => void;
  setDimensionTarget: (task: DimensionTarget) => void;
  post: TaskSubmit;
  dimensionToneById: ReturnType<typeof dimensionTones>;
}): React.ReactElement {
  const { modal } = AntdApp.useApp();
  const { patch, reset } = useListParams();
  const { user: me, canManage, today } = data;
  const rows = data.tasks.rows;
  const paging = useServerTable<TaskRow>(data.tasks);
  const virtual = rows.length >= 50;
  const rowSelection = useMemo(
    () => ({ selectedRowKeys: selectedKeys, onChange: setSelectedKeys, columnWidth: SELECTION_COLUMN_WIDTH }),
    [selectedKeys, setSelectedKeys],
  );
  const table = useMemo(() => {
    const isAdmin = me.role === "admin";
    const openDetail = (task: TaskRow): void => patch({ task: task.id });
    /**
     * 「所属组织」列只对管理员渲染（D-28 的合并视图要能看出每行属于哪个组织）。
     * 列头用与新建/编辑表单**逐字相同**的「所属组织」：同一个字段在列表与表单里只有一个说法（D-47）。
     */
    const orgColumn: NonNullable<TableProps<TaskRow>["columns"]> = [
      {
        title: "所属组织",
        dataIndex: "orgName",
        key: "orgName",
        shouldCellUpdate: (next, prev) => next.orgName !== prev.orgName,
        width: 140,
        render: (_value, task) =>
          task.orgName ? <Tag color="blue">{task.orgName}</Tag> : <Typography.Text type="secondary">—</Typography.Text>,
      },
    ];

    const columns: TableProps<TaskRow>["columns"] = [
      {
        title: "任务",
        dataIndex: "title",
        key: "title",
        // 虚拟表格会均分未标宽的列，为任务标题和标签预留可读宽度。
        ...(virtual ? { width: 340 } : {}),
        // 表头排序交给服务端（客户端比较器只能排当前这一页）：`sorter: true` 只负责画箭头，
        // 箭头状态与「点了排序」都由 useServerTable 受控（唯一真相是 URL 上的 ?sort=）
        sorter: true,
        sortOrder: paging.sortOrderOf("title"),
        render: (_value, task) => (
          <Space orientation="vertical" size={4} style={{ width: "100%" }}>
            <Flex align="center" gap={6} wrap style={{ width: "100%" }}>
              <TaskHandled task={task} handled={data.personal[task.id]?.handled ?? false} compact />
              <Tooltip title={task.title.length > 20 ? task.title : ""}>
                <Button color="primary" variant="link" className="link-button task-title-link" onClick={() => openDetail(task)}>
                  {task.title}
                </Button>
              </Tooltip>
              <Tag color={PRIORITY_COLOR[task.priority] ?? "default"} variant="filled">
                {task.priority}
              </Tag>
              {task.isPrivate ? (
                <Tag color="purple" variant="filled">
                  私密
                </Tag>
              ) : null}
              {isOverdue(task, today) ? (
                <Tag color="red" variant="filled">
                  已逾期
                </Tag>
              ) : null}
              {task.archivedAt ? <Tag variant="filled">已归档</Tag> : null}
              <TaskDimensionTags state={data.personal[task.id]} dimensions={data.dimensions} tones={dimensionToneById} />
            </Flex>
            {task.description ? (
              // 说明是「副行」：单行省略 + 悬停全文（antd v6 的 `Text` 不再支持 rows，多行省略要用 Paragraph）
              <Typography.Text
                type="secondary"
                ellipsis={{ tooltip: task.description.length > 40 ? task.description : "" }}
                style={{ display: "block", maxWidth: "100%" }}
              >
                {task.description}
              </Typography.Text>
            ) : null}
          </Space>
        ),
      },
      {
        title: "状态",
        dataIndex: "status",
        key: "status",
        shouldCellUpdate: (next, prev) => next.status !== prev.status,
        width: 110,
        render: (_value, task) => <TaskStatusTag status={task.status} />,
      },
      {
        title: "负责人",
        dataIndex: "ownerName",
        key: "ownerName",
        shouldCellUpdate: (next, prev) => next.ownerName !== prev.ownerName,
        width: 140,
        render: (_value, task) => task.ownerName ?? <Typography.Text type="secondary">未分配</Typography.Text>,
      },
      {
        title: "发布人",
        dataIndex: "publisher",
        key: "publisher",
        width: 125,
      },
      {
        title: "进度",
        dataIndex: "progress",
        key: "progress",
        shouldCellUpdate: (next, prev) => next.progress !== prev.progress,
        width: 180,
        sorter: true,
        sortOrder: paging.sortOrderOf("progress"),
        render: (_value, task) => <Progress percent={task.progress} size="small" />,
      },
      {
        title: "截止日期",
        dataIndex: "dueDate",
        key: "dueDate",
        width: 130,
        sorter: true,
        sortOrder: paging.sortOrderOf("dueDate"),
        render: (_value, task) =>
          task.dueDate ? (
            <Typography.Text {...(isOverdue(task, today) ? { type: "danger" as const } : {})}>{task.dueDate}</Typography.Text>
          ) : (
            <Typography.Text type="secondary">未设置</Typography.Text>
          ),
      },
      {
        // 「更新时间范围」筛选器与默认排序真正作用的就是这一列（loader 里按 updated_at 过滤 + ORDER BY updated_at DESC）。
        // 以前列表只有「截止日期」列，筛选项落在用户看不见的字段上 —— 补上这一列，筛选字段与显示字段才对得上。
        title: "最近更新",
        dataIndex: "updatedAt",
        key: "updatedAt",
        shouldCellUpdate: (next, prev) => next.updatedAt !== prev.updatedAt,
        width: 160,
        sorter: true,
        sortOrder: paging.sortOrderOf("updatedAt"),
        render: (_value, task) => (
          <Typography.Text type="secondary" title={dayjs(task.updatedAt).format("YYYY-MM-DD HH:mm")}>
            {dayjs(task.updatedAt).format("MM-DD HH:mm")}
          </Typography.Text>
        ),
      },
      ...(isAdmin ? orgColumn : []),
      {
        title: "操作",
        key: "actions",
        // 图标动作按钮每个约 36px（`size="small"` + `variant="text"`），最多 8 个；
        // 普通成员只有「设置维度 + 详情」两个。
        width: canManage || me.isProduct ? 320 : 120,
        align: "right",
        ellipsis: false,
        render: (_value, task) => {
          const isOwner = task.ownerId === me.id;
          const canReview = canReviewTask(me, task);
          const canReport = isOwner && !task.archivedAt && task.status !== "completed" && task.status !== "pending_review";
          const actions: RowAction[] = [
            {
              key: "dimension",
              label: "设置维度",
              icon: <SettingOutlined />,
              onClick: () => setDimensionTarget(task),
            },
            {
              key: "detail",
              label: canReport ? "汇报进度" : "详情",
              icon: canReport ? <RiseOutlined /> : <EyeOutlined />,
              onClick: () => openDetail(task),
            },
          ];
          if (canEditTask(me, task)) {
            actions.push({
              key: "edit",
              label: "编辑",
              icon: <EditOutlined />,
              disabled: Boolean(task.archivedAt),
              // 只开表单抽屉，不顺手把详情挂到 URL：编辑/改派是独立动作，不该顺带弹一次任务详情
              onClick: () => openEdit(task),
            });
          }
          if (canReassignTask(me, task, me.assistantIds)) {
            actions.push({
              key: "reassign",
              label: "改派",
              icon: <UserSwitchOutlined />,
              disabled: Boolean(task.archivedAt),
              onClick: () => openReassign(task),
            });
            if (canManage && canSendReminder(task, me.id, today)) {
              actions.push({
                key: "remind",
                label: "手动提醒",
                icon: <BellOutlined />,
                onClick: () =>
                  confirmAction(modal, {
                    title: "发送逾期提醒？",
                    content: `将向负责人发送一条关于「${task.title}」的站内提醒，可重复发送。`,
                    okText: "发送提醒",
                    onOk: () => post({ intent: "remind", taskId: task.id }),
                  }),
              });
            }
          }
          if (canReview && task.status === "pending_review") {
            actions.push({
              key: "approve",
              label: "通过验收",
              icon: <CheckOutlined />,
              tone: "primary",
              onClick: () =>
                confirmAction(modal, {
                  title: "确认通过验收？",
                  content: "通过后任务状态变为「已完成」，进度锁定为 100%。",
                  okText: "通过验收",
                  onOk: () => post({ intent: "approve", taskId: task.id }),
                }),
            });
            actions.push({
              key: "return",
              label: "退回修改",
              icon: <RollbackOutlined />,
              onClick: () => {
                let reason = RETURN_NOTE_DEFAULT;
                modal.confirm({
                  title: "退回修改",
                  content: (
                    <Input.TextArea
                      rows={3}
                      defaultValue={RETURN_NOTE_DEFAULT}
                      maxLength={200}
                      onChange={(event) => (reason = event.target.value)}
                    />
                  ),
                  okText: "退回修改",
                  cancelText: "取消",
                  onOk: () => post({ intent: "return", taskId: task.id, note: reason }),
                });
              },
            });
          }
          if (canManage && !task.archivedAt) {
            actions.push({
              key: "archive",
              label: "归档任务",
              icon: <InboxOutlined />,
              onClick: () =>
                confirmAction(modal, {
                  title: "归档该任务？",
                  content: "归档后任务从列表隐藏，可打开「显示归档」开关查看并恢复。",
                  okText: "归档",
                  onOk: () => post({ intent: "archive", taskId: task.id }),
                }),
            });
          }
          if (canManage && task.archivedAt) {
            actions.push({
              key: "restore",
              label: "恢复任务",
              icon: <UndoOutlined />,
              onClick: () => post({ intent: "restore", taskId: task.id }),
            });
            actions.push({
              key: "delete",
              label: "彻底删除",
              icon: <DeleteOutlined />,
              tone: "danger",
              onClick: () =>
                confirmDanger(modal, {
                  title: `彻底删除「${task.title}」？`,
                  content: "删除后连同评论与进度记录一并移除，无法恢复。",
                  okText: "彻底删除",
                  onOk: () => post({ intent: "delete", taskId: task.id }),
                }),
            });
          }
          return <RowActions actions={actions} disabled={busy} />;
        },
      },
    ];
    return dataTable<TaskRow>({ columns, selectable: canManage });
  }, [
    me,
    canManage,
    today,
    virtual,
    patch,
    paging,
    data.personal,
    data.dimensions,
    dimensionToneById,
    setDimensionTarget,
    openEdit,
    openReassign,
    modal,
    post,
    busy,
  ]);
  return (
    <Table<TaskRow>
      {...table}
      rowKey="id"
      size="middle"
      dataSource={rows}
      loading={busy}
      {...(canManage ? { rowSelection } : {})}
      {...(virtual && typeof table.scroll?.x === "number" ? { virtual: true, scroll: { ...table.scroll, y: 520 } } : {})}
      pagination={paging.pagination}
      onChange={paging.onTableChange}
      locale={{
        emptyText: (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={
              <Space orientation="vertical" size={2}>
                <Typography.Text strong>{filtered ? "没有符合条件的任务" : "暂无任务"}</Typography.Text>
                <Typography.Text type="secondary">
                  {filtered ? "调整筛选条件，或重置后查看全部任务。" : "点击右上角「新建任务」派发第一条任务。"}
                </Typography.Text>
              </Space>
            }
          >
            {filtered ? <Button onClick={reset}>重置筛选</Button> : null}
          </Empty>
        ),
      }}
    />
  );
});

function CreateTaskDrawer({
  data,
  open,
  busy,
  error,
  onClose,
  post,
}: {
  data: TasksData;
  open: boolean;
  busy: boolean;
  error: string;
  onClose: () => void;
  post: TaskSubmit;
}): React.ReactElement {
  const { canManage } = data;
  const isAdmin = data.user.role === "admin";
  const [createForm] = Form.useForm<TaskFormValues>();
  const activeOrganizations = data.organizations.filter((org) => org.status === "active");
  /** 新建时的负责人候选：管理员按所选组织过滤（负责人必须属于任务所在组织） */
  const createOrgId = (Form.useWatch("orgId", createForm) as string | undefined) ?? "";
  const createAssigneePool = isAdmin
    ? data.members.filter((member) => member.role === "admin" || member.orgId === createOrgId)
    : data.members;
  const dimensionOptions = data.dimensions.map((item) => ({ value: item.id, label: item.name }));
  return (
    <FormDrawer
      open={open}
      title="新建任务"
      okText="创建任务"
      form={createForm}
      submitting={busy}
      error={error}
      width={620}
      initialValues={{
        priority: "P1",
        ownerId: canManage ? "" : data.user.id,
        // 与 /todos、/notes 一致：管理员建任务时的默认组织跟随页面上的组织筛选器（D-28 的接缝），
        // 否则在「贝塔组」筛选下新建，任务会落到第一个组织，建完就从当前列表里消失。
        orgId: data.org || activeOrganizations.at(0)?.id || "",
        isPrivate: false,
        dimensionIds: data.dimensions.some((item) => item.id === data.dimension) ? [data.dimension] : [],
      }}
      onCancel={onClose}
      onFinish={(values) => {
        const title = values.title?.trim();
        if (!title) return;
        post({
          intent: "create",
          title,
          description: values.description ?? "",
          priority: values.priority ?? "P1",
          ownerId: values.ownerId || "unassigned",
          ...(!isAdmin
            ? { expectedOrgId: data.user.orgId, assistantAssignment: !canManage && !!values.ownerId && values.ownerId !== data.user.id }
            : {}),
          dueDate: values.dueDate ? values.dueDate.format("YYYY-MM-DD") : null,
          isPrivate: Boolean(values.isPrivate),
          dimensionIds: values.dimensionIds ?? [],
          ...(isAdmin ? { orgId: values.orgId ?? "" } : {}),
        });
      }}
    >
      <Form.Item name="title" label="任务标题" rules={[{ required: true, message: "请输入任务标题" }]}>
        <Input placeholder="例如：整理 2026 秋季报价单" maxLength={120} />
      </Form.Item>
      <Form.Item name="description" label="任务说明">
        <Input.TextArea rows={3} maxLength={500} showCount placeholder="交付标准、背景信息（可选）" />
      </Form.Item>
      <Form.Item name="dimensionIds" label="个人任务维度（可选）" extra="可选择多个，也可创建后再设置；仅影响你自己的分类。">
        <Select mode="multiple" allowClear showSearch={{ optionFilterProp: "label" }} options={dimensionOptions} placeholder="暂不分类" />
      </Form.Item>
      <Flex gap="middle" wrap>
        <Form.Item name="priority" label="优先级" style={{ minWidth: 160, flex: 1 }}>
          <Select options={PRIORITY_OPTIONS} />
        </Form.Item>
        <Form.Item name="dueDate" label="截止日期" style={{ minWidth: 160, flex: 1 }}>
          <DatePicker format="YYYY-MM-DD" style={{ width: "100%" }} placeholder="可选" />
        </Form.Item>
      </Flex>
      {isAdmin ? (
        <Form.Item name="orgId" label="所属组织" rules={[{ required: true, message: "请选择任务所属组织" }]}>
          <Select placeholder="请选择所属组织" options={activeOrganizations.map((org) => ({ value: org.id, label: org.name }))} />
        </Form.Item>
      ) : null}
      {canManage || data.user.isProduct ? (
        <Flex gap="middle" wrap align="flex-end">
          <Form.Item name="ownerId" label="负责人" style={{ minWidth: 220, flex: 1 }}>
            <Select
              placeholder="未分配"
              showSearch={{ optionFilterProp: "label" }}
              options={
                canManage
                  ? [
                      { value: "", label: "未分配" },
                      ...createAssigneePool
                        .filter((member) => member.isActive)
                        .map((member) => ({ value: member.id, label: memberLabel(member) })),
                    ].toSorted(
                      (a, b) => Number(data.user.assistantIds.includes(b.value)) - Number(data.user.assistantIds.includes(a.value)),
                    )
                  : [{ value: data.user.id, label: data.user.name + "（本人）" }, ...data.supervised]
              }
            />
          </Form.Item>
          {canManage && (
            <Form.Item name="isPrivate" label="私密任务" valuePropName="checked" tooltip="私密任务仅发布人、负责人与全局管理员可见">
              <Checkbox>仅发布人、负责人与全局管理员可见</Checkbox>
            </Form.Item>
          )}
        </Flex>
      ) : null}
    </FormDrawer>
  );
}

/* ------------------------------------------------------------------ 详情抽屉 */

/**
 * 任务详情抽屉：**只读展示 + 明确的动作按钮**。
 * 编辑 / 改派 / 验收 / 归档等写操作都从抽屉里触发对应的表单抽屉或确认框，抽屉本身不内嵌可编辑表单，
 * 避免「看着像详情、改了就提交」的误操作（旧实现把编辑表单直接铺在抽屉里）。
 */
function TaskDetailDrawer({
  task,
  activity,
  me,
  canManage,
  showOrg,
  busy,
  onClose,
  onEdit,
  onReassign,
  onPost,
  personalControls,
}: {
  task: TaskRow;
  activity: ActivityRow[];
  me: Me;
  canManage: boolean;
  showOrg: boolean;
  busy: boolean;
  onClose: () => void;
  onEdit: () => void;
  onReassign: () => void;
  onPost: (payload: Record<string, unknown>) => void;
  personalControls: React.ReactNode;
}): React.ReactElement {
  const { modal } = AntdApp.useApp();
  const today = dayjs().format("YYYY-MM-DD");
  // 详情抽屉里的「编辑」按钮与服务端共用同一判据：管理角色或任务发布人本人
  const canEdit = canEditTask(me, task);
  // 评论允许作者事后改错字：只改 content 并记录 edited_at，created_at 不变，时间线次序稳定
  const [editingCommentId, setEditingCommentId] = useState<string | null>(null);
  const [commentDraft, setCommentDraft] = useState("");
  const startCommentEdit = (item: ActivityRow): void => {
    setEditingCommentId(item.id);
    setCommentDraft(item.content);
  };
  const cancelCommentEdit = (): void => {
    setEditingCommentId(null);
    setCommentDraft("");
  };
  const saveCommentEdit = (): void => {
    const content = commentDraft.trim();
    if (!content || !editingCommentId || busy) return;
    onPost({ intent: "edit-comment", taskId: task.id, commentId: editingCommentId, content });
    cancelCommentEdit();
  };

  const items: DescriptionsProps["items"] = [
    { key: "owner", label: "负责人", children: task.ownerName ?? "未分配" },
    { key: "publisher", label: "发布人", children: task.publisher },
    {
      key: "status",
      label: "状态",
      children: <TaskStatusTag status={task.status} />,
    },
    {
      key: "priority",
      label: "优先级",
      children: (
        <Tag color={PRIORITY_COLOR[task.priority] ?? "default"} variant="filled">
          {task.priority}
        </Tag>
      ),
    },
    {
      key: "due",
      label: "截止日期",
      children: task.dueDate ? (
        <Typography.Text {...(isOverdue(task, today) ? { type: "danger" as const } : {})}>
          {task.dueDate}
          {isOverdue(task, today) ? "（已逾期）" : ""}
        </Typography.Text>
      ) : (
        "未设置"
      ),
    },
    { key: "created", label: "创建时间", children: dayjs(task.createdAt).format("YYYY-MM-DD HH:mm") },
    { key: "updated", label: "最近更新", children: dayjs(task.updatedAt).format("YYYY-MM-DD HH:mm") },
    ...(showOrg && task.orgName ? [{ key: "org", label: "所属组织", children: task.orgName, span: 2 }] : []),
    { key: "description", label: "任务说明", children: task.description || "—", span: 2 },
  ];

  return (
    <Drawer
      open
      placement="right"
      size={640}
      onClose={onClose}
      title={
        <Space orientation="vertical" size={0}>
          <Typography.Text type="secondary">任务详情</Typography.Text>
          <Typography.Text strong>{task.title}</Typography.Text>
        </Space>
      }
      extra={
        (canEdit || canManage) && !task.archivedAt ? (
          <Space size="small">
            {canEdit ? (
              <Button icon={<EditOutlined />} onClick={onEdit} disabled={busy}>
                编辑
              </Button>
            ) : null}
            {canReassignTask(me, task, me.assistantIds) ? (
              <Button icon={<UserSwitchOutlined />} onClick={onReassign} disabled={busy}>
                改派
              </Button>
            ) : null}
          </Space>
        ) : null
      }
    >
      <Flex vertical gap="middle" className="page-stack">
        {task.archivedAt ? <Alert type="warning" showIcon title="该任务已归档，恢复前不能更新进度或验收" /> : null}

        <Descriptions size="small" column={2} items={items} />
        <Card variant="outlined" size="small" title="我的处理情况">
          {personalControls}
        </Card>

        {/* 状态与进度：与编辑抽屉共用同一个面板（列表「状态」「进度」两列在这两个抽屉里都有对应字段与入口） */}
        <TaskProgressPanel task={task} me={me} busy={busy} onPost={onPost} />

        {canManage ? (
          <Space wrap size="small">
            {task.archivedAt ? (
              <>
                <Button icon={<UndoOutlined />} disabled={busy} onClick={() => onPost({ intent: "restore", taskId: task.id })}>
                  恢复任务
                </Button>
                <Button
                  color="danger"
                  variant="outlined"
                  icon={<DeleteOutlined />}
                  disabled={busy}
                  onClick={() =>
                    confirmDanger(modal, {
                      title: `彻底删除「${task.title}」？`,
                      content: "删除后连同评论与进度记录一并移除，无法恢复。",
                      okText: "彻底删除",
                      onOk: () => onPost({ intent: "delete", taskId: task.id }),
                    })
                  }
                >
                  彻底删除
                </Button>
              </>
            ) : (
              <>
                {canSendReminder(task, me.id, today) ? (
                  <Button
                    icon={<BellOutlined />}
                    disabled={busy}
                    onClick={() =>
                      confirmAction(modal, {
                        title: "发送逾期提醒？",
                        content: `将向负责人发送一条关于「${task.title}」的站内提醒，可重复发送。`,
                        okText: "发送提醒",
                        onOk: () => onPost({ intent: "remind", taskId: task.id }),
                      })
                    }
                  >
                    手动提醒
                  </Button>
                ) : null}
                <Button
                  icon={<InboxOutlined />}
                  disabled={busy}
                  onClick={() =>
                    confirmAction(modal, {
                      title: "归档该任务？",
                      content: "归档后任务从列表隐藏（可勾选「显示归档」查看），之后可以恢复。",
                      okText: "归档",
                      onOk: () => onPost({ intent: "archive", taskId: task.id }),
                    })
                  }
                >
                  归档任务
                </Button>
              </>
            )}
          </Space>
        ) : null}

        <Card variant="outlined" size="small" title="协作时间线">
          {activity.length ? (
            <Timeline
              items={activity.map((item) => {
                const mine = item.kind === "comment" && item.authorId === me.id && canCommentTask(me, task);
                const editing = editingCommentId === item.id;
                return {
                  key: `${item.kind}-${item.id}`,
                  title: dayjs(item.createdAt).format("YYYY-MM-DD HH:mm"),
                  color: TIMELINE_COLOR[item.kind] ?? "blue",
                  content: (
                    <Space orientation="vertical" size={2} className="list-block">
                      <Flex align="center" justify="space-between" gap="small">
                        <Typography.Text strong>
                          {item.authorName ?? "系统"}
                          {EVENT_LABEL[item.kind] ? ` · ${EVENT_LABEL[item.kind]}` : ""}
                        </Typography.Text>
                        {mine && !editing ? (
                          <Button
                            size="small"
                            color="default"
                            variant="text"
                            icon={<EditOutlined />}
                            onClick={() => startCommentEdit(item)}
                            disabled={busy}
                          >
                            修改
                          </Button>
                        ) : null}
                      </Flex>
                      {editing ? (
                        <Flex vertical gap="small" className="timeline-comment-editor">
                          <Input.TextArea
                            value={commentDraft}
                            onChange={(event) => setCommentDraft(event.target.value)}
                            autoSize={{ minRows: 2, maxRows: 6 }}
                            maxLength={500}
                            showCount
                            autoFocus
                          />
                          <Space>
                            <Button
                              size="small"
                              color="primary"
                              variant="solid"
                              onClick={saveCommentEdit}
                              disabled={busy || !commentDraft.trim()}
                            >
                              保存
                            </Button>
                            <Button size="small" onClick={cancelCommentEdit} disabled={busy}>
                              取消
                            </Button>
                          </Space>
                        </Flex>
                      ) : (
                        <Typography.Text>
                          {item.content}
                          {item.progress !== null ? `（${item.progress}%）` : ""}
                          {item.editedAt ? <Typography.Text type="secondary">（已编辑）</Typography.Text> : null}
                        </Typography.Text>
                      )}
                    </Space>
                  ),
                };
              })}
            />
          ) : (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无记录" />
          )}
        </Card>

        {canCommentTask(me, task) ? <CommentBox taskId={task.id} busy={busy} onPost={onPost} /> : <Tag>仅查看</Tag>}
      </Flex>
    </Drawer>
  );
}

/**
 * 「状态与进度」面板：**详情抽屉与编辑抽屉共用同一份实现**（写操作只有一处，不会两套口径）。
 *
 * 为什么状态/进度不做成可自由填写的表单字段：它们不是元信息，而是被动作驱动的状态机——
 * 进度只能由负责人本人汇报（`reportProgress`），状态由进度与验收推导
 * （`submitReview` / `approveTask` / `returnTask`；`PATCH /api/tasks/:id` 明确拒绝 status/progress，见契约用例
 * `tasks.patch.managerA.reject-progress`）。因此这里把「当前值」只读展示，把**当前允许的流转**平铺成按钮：
 * 列表上能看到的「状态」「进度」两列，在 CRUD 抽屉里都能看到、并且都有合法的修改入口。
 *
 * 「通过 / 退回」只在 `canReviewTask` 成立时渲染（D-58）：发布任务的经理或产品员可以验收，
 * 管理员只作应急兜底，负责人不能验收自己的活。负责人到 100% 后由进度汇报动作自动进入待验收，不再渲染
 * 一个置灰的「提交验收」按钮。
 */
function TaskProgressPanel({
  task,
  me,
  busy,
  onPost,
}: {
  task: TaskRow;
  me: Me;
  busy: boolean;
  onPost: (payload: Record<string, unknown>) => void;
}): React.ReactElement {
  const { modal } = AntdApp.useApp();
  const isOwner = task.ownerId === me.id;
  const canReport = isOwner && !task.archivedAt && task.status !== "completed" && task.status !== "pending_review";
  const pending = task.status === "pending_review";
  const canReview = canReviewTask(me, task);
  return (
    <>
      <Card variant="outlined" size="small" title="状态与进度">
        <Flex vertical gap="small">
          <Descriptions
            size="small"
            column={2}
            items={[
              {
                key: "status",
                label: "状态",
                children: <TaskStatusTag status={task.status} />,
              },
              { key: "progress", label: "进度", children: `${task.progress}%` },
            ]}
          />
          <Progress percent={task.progress} status={task.status === "completed" ? "success" : "active"} />
          <Typography.Text type="secondary">汇报到 100% 后，自己发布给自己的任务直接完成，其他任务交由发布人验收。</Typography.Text>
          {pending ? (
            <Typography.Text type="secondary">
              {/* 提示分三种，判据与服务端一致：① 该我验收；② 我是负责人不能自验收；③ 其余人等待发布人。 */}
              {canReview
                ? "这条任务等待你验收。"
                : isOwner
                  ? "你是任务负责人，已提交验收，等待任务发布人处理。"
                  : "已提交验收，等待任务发布人处理。"}
            </Typography.Text>
          ) : null}
          {pending && !task.archivedAt && canReview ? (
            <Space wrap size="small">
              <Button
                color="primary"
                variant="solid"
                icon={<CheckOutlined />}
                disabled={busy}
                onClick={() =>
                  confirmAction(modal, {
                    title: "确认通过验收？",
                    content: "通过后任务状态变为「已完成」，进度锁定为 100%。",
                    okText: "通过验收",
                    onOk: () => onPost({ intent: "approve", taskId: task.id }),
                  })
                }
              >
                通过验收
              </Button>
              <Button
                icon={<RollbackOutlined />}
                disabled={busy}
                onClick={() => {
                  let reason = RETURN_NOTE_DEFAULT;
                  modal.confirm({
                    title: "退回修改",
                    content: (
                      <Input.TextArea
                        rows={3}
                        defaultValue={RETURN_NOTE_DEFAULT}
                        maxLength={200}
                        onChange={(event) => (reason = event.target.value)}
                      />
                    ),
                    okText: "退回修改",
                    cancelText: "取消",
                    onOk: () => onPost({ intent: "return", taskId: task.id, note: reason }),
                  });
                }}
              >
                退回修改
              </Button>
            </Space>
          ) : null}
        </Flex>
      </Card>

      {canReport ? <ProgressReporter task={task} busy={busy} onPost={onPost} /> : null}
    </>
  );
}

/** 进度汇报：只有负责人本人可见；滑杆 + 说明一起提交（服务端会写一条进度日志） */
function ProgressReporter({
  task,
  busy,
  onPost,
}: {
  task: TaskRow;
  busy: boolean;
  onPost: (payload: Record<string, unknown>) => void;
}): React.ReactElement {
  const [form] = Form.useForm<{ progress: number; note?: string }>();
  const progress = (Form.useWatch("progress", form) as number | undefined) ?? task.progress;
  const note = Form.useWatch("note", form) as string | undefined;
  return (
    <Card variant="outlined" size="small" title="汇报进度">
      <Form
        form={form}
        layout="vertical"
        initialValues={{ progress: task.progress, note: "" }}
        onFinish={(values: { progress?: number; note?: string }) => {
          const next = values.progress ?? task.progress;
          const trimmed = values.note?.trim() ?? "";
          if (next === task.progress && !trimmed) return;
          onPost({ intent: "progress", taskId: task.id, progress: next, ...(trimmed ? { note: trimmed } : {}) });
        }}
      >
        <Form.Item name="progress" label={`当前进度：${progress}%`} style={{ marginBottom: 12 }}>
          <Slider min={0} max={100} marks={{ 0: "0%", 50: "50%", 100: "100%" }} />
        </Form.Item>
        <Flex gap="small" align="flex-end" wrap>
          <Form.Item name="note" label="进展说明" style={{ flex: 1, minWidth: 220, marginBottom: 0 }}>
            <Input placeholder="可选：这一轮做了什么" maxLength={200} />
          </Form.Item>
          <Button
            color="primary"
            variant="solid"
            htmlType="submit"
            icon={<CheckOutlined />}
            disabled={busy || (progress === task.progress && !note?.trim())}
          >
            保存进度
          </Button>
        </Flex>
      </Form>
    </Card>
  );
}

/** 概览条里的一项指标：小标签 + 大数字，用细分隔线分组，不单独占卡片 */
function TaskMetric({
  label,
  value,
  unit,
  tone,
}: {
  label: string;
  value: number | string;
  unit?: string;
  tone?: "danger";
}): React.ReactElement {
  return (
    <div className="task-metric">
      <span className="task-metric-label">{label}</span>
      <span className={tone === "danger" ? "task-metric-value is-danger" : "task-metric-value"}>
        {value}
        {unit ? <span className="task-metric-unit">{unit}</span> : null}
      </span>
    </div>
  );
}

/** 评论框：所有能看到任务的人都能留言，写进同一条协作时间线 */
function CommentBox({
  taskId,
  busy,
  onPost,
}: {
  taskId: string;
  busy: boolean;
  onPost: (payload: Record<string, unknown>) => void;
}): React.ReactElement {
  const [form] = Form.useForm<{ comment?: string }>();
  return (
    <Form
      form={form}
      onFinish={(values: { comment?: string }) => {
        const comment = values.comment?.trim();
        if (!comment || busy) return;
        onPost({ intent: "comment", taskId, content: comment });
        form.resetFields();
      }}
    >
      <Flex gap="small" align="center">
        <Form.Item name="comment" style={{ flex: 1, marginBottom: 0 }}>
          <Input placeholder="添加评论（会通知任务参与者）" maxLength={500} allowClear />
        </Form.Item>
        <Form.Item style={{ marginBottom: 0 }}>
          <Tooltip title="发送评论">
            <Button color="primary" variant="solid" htmlType="submit" icon={<SendOutlined />} disabled={busy} />
          </Tooltip>
        </Form.Item>
      </Flex>
    </Form>
  );
}
