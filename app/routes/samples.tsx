import type React from "react";
import { SampleImagePreview, SampleImageThumb } from "../components/sample-image";
import { SampleBoard } from "../components/sample-board";
import { TaskDimensionManager } from "../components/task-dimensions";
import { SampleImageUpload } from "../components/sample-image-upload";
import { SampleResourceLink } from "../components/sample-resource-link";
import { useEffect, useRef, useState } from "react";
import { useFetcher, useLoaderData, useNavigation, useRevalidator, useSearchParams } from "react-router";
import {
  Alert,
  App as AntdApp,
  Button,
  Card,
  Checkbox,
  Descriptions,
  Drawer,
  Dropdown,
  Empty,
  Flex,
  Form,
  DatePicker,
  Input,
  Modal,
  Progress,
  Select,
  Space,
  Spin,
  Switch,
  Table,
  Tag,
  Typography,
} from "antd";
import type { TableColumnsType } from "antd";
import {
  DownloadOutlined,
  EditOutlined,
  FileExcelOutlined,
  MoreOutlined,
  PlusOutlined,
  ReloadOutlined,
  SettingOutlined,
  RightOutlined,
} from "@ant-design/icons";
import dayjs, { type Dayjs } from "dayjs";
import { dataTable } from "../components/table-layout";
import { PageHeader } from "../components/page-header";
import { FormDrawer } from "../components/crud-drawer";
import { lazy, Suspense } from "react";
import { pagingOf } from "../lib/paging";
import { useServerTable } from "../components/crud-hooks";
import { fail, ok } from "../lib/http.server";
import { readPayload } from "../lib/form.server";
import { listOrganizations } from "../lib/organization.server";
import { isLeadershipUser } from "../lib/order-tracking/access.server";
import { adoptPendingSampleImage } from "../lib/sample-tracking/images.server";
import { manageSampleDimension, moveSample, sampleDimensions } from "../lib/sample-tracking/dimensions.server";
import {
  createSample,
  deleteSample,
  getSample,
  reassignSample,
  sampleTrackerOptions,
  samplesPage,
  updateSample,
  updateSampleNode,
  type SampleFilters,
  type SampleNodeRow,
  type SampleRow,
} from "../lib/sample-tracking/store.server";
import { requireUserOrRedirect } from "../lib/ui.server";

type SampleDetailData = NonNullable<ReturnType<typeof getSample>>;
type SampleSummary = ReturnType<typeof samplesPage>["rows"][number];
const SampleTrackingImportDrawer = lazy(async () => ({
  default: (await import("../components/sample-tracking-import-drawer")).SampleTrackingImportDrawer,
}));

const EVENT_LABEL: Record<string, string> = {
  reassign: "改派",
  complete: "完成",
  reopen: "重开",
  skip: "不适用",
  restore: "恢复待办",
  import: "导入标记",
};

function nodeTone(node: SampleNodeRow): { label: string; color: string } {
  if (node.status === "done") return { label: "已完成", color: "success" };
  if (node.status === "skipped") return { label: "不适用", color: "default" };
  return { label: "待跟进", color: "default" };
}

/* ------------------------------------------------------------------ loader / action */

export async function loader({ request }: { request: Request }) {
  const user = requireUserOrRedirect(request);
  const url = new URL(request.url);
  const board = url.searchParams.get("board") === "1";
  const dimensions = sampleDimensions(user);
  const dimension = url.searchParams.get("dimension");
  const filters: SampleFilters = {
    dimension: dimension === "unclassified" || dimensions.some((item) => item.id === dimension) ? dimension! : undefined,
    ...(url.searchParams.get("q") ? { q: url.searchParams.get("q")! } : {}),
    ...(url.searchParams.get("orgId") ? { orgId: url.searchParams.get("orgId")! } : {}),
  };
  const sampleId = url.searchParams.get("sample");
  const samples = samplesPage(user, filters, pagingOf(url.searchParams, 20), board);
  const detail = sampleId ? getSample(user, sampleId) : null;
  const leadership = isLeadershipUser(user);
  const canDeleteSample = detail
    ? !leadership &&
      (user.role === "admin" || (user.orgId === detail.sample.orgId && (user.role === "manager" || detail.sample.createdBy === user.id)))
    : false;
  const organizations = user.role === "admin" ? listOrganizations(user).filter((item) => item.status === "active") : [];
  const orgOptions = organizations.length
    ? organizations.map((item) => ({ id: item.id, name: item.name }))
    : user.orgId
      ? [{ id: user.orgId, name: user.orgName ?? "本组织" }]
      : [];
  return {
    me: { id: user.id, name: user.name, role: user.role, orgId: user.orgId },
    filters,
    board,
    dimensions,
    trackers: detail ? sampleTrackerOptions(user, detail.sample) : [],
    samples,
    detail,
    canDeleteSample,
    organizations: orgOptions,
    leadership,
  };
}

export async function action({ request }: { request: Request }): Promise<Response> {
  const user = requireUserOrRedirect(request);
  const payload = await readPayload(request);
  const intent = String(payload.intent);
  if (intent === "dimension-create" || intent === "dimension-update" || intent === "dimension-delete") {
    return Response.json(manageSampleDimension(user, intent, String(payload.dimensionId ?? ""), payload.name));
  }
  if (intent === "move-dimension" || intent === "reassign") {
    const id = String(payload.sampleId ?? "");
    const result =
      intent === "move-dimension"
        ? moveSample(user, id, String(payload.dimensionId ?? ""))
        : reassignSample(user, id, String(payload.previousId ?? ""), String(payload.trackerId ?? ""));
    return result.ok ? ok(result.data) : fail(result.code, result.message, result.status);
  }
  if (intent === "create-sample") {
    const result = createSample(user, {
      ...(typeof payload.orgId === "string" && payload.orgId ? { orgId: payload.orgId } : {}),
      itemNo: String(payload.itemNo ?? ""),
      sampleType: String(payload.sampleType ?? ""),
      designer: String(payload.designer ?? ""),
      imageUrl: String(payload.imageUrl ?? ""),
      factory: String(payload.factory ?? ""),
      color: String(payload.color ?? ""),
      plannedSampleDate: typeof payload.plannedSampleDate === "string" ? payload.plannedSampleDate : null,
      requiredSampleDate: typeof payload.requiredSampleDate === "string" ? payload.requiredSampleDate : null,
    });
    if (result.ok) await adoptPendingSampleImage(result.data.id, String(payload.imageUrl ?? ""));
    return result.ok ? ok(result.data) : fail(result.code, result.message, result.status);
  }
  if (intent === "update-sample") {
    const sampleId = String(payload.sampleId ?? "");
    if (!sampleId) return fail("VALIDATION_ERROR", "参数不完整", 400);
    const date = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);
    const result = updateSample(user, sampleId, {
      ...(typeof payload.orgId === "string" && payload.orgId ? { orgId: payload.orgId } : {}),
      itemNo: String(payload.itemNo ?? ""),
      sampleType: String(payload.sampleType ?? ""),
      designer: String(payload.designer ?? ""),
      imageUrl: String(payload.imageUrl ?? ""),
      factory: String(payload.factory ?? ""),
      color: String(payload.color ?? ""),
      plannedSampleDate: date(payload.plannedSampleDate),
      requiredSampleDate: date(payload.requiredSampleDate),
    });
    return result.ok ? ok(result.data) : fail(result.code, result.message, result.status);
  }
  if (intent === "delete-sample") {
    const sampleId = String(payload.sampleId ?? "");
    if (!sampleId) return fail("VALIDATION_ERROR", "参数不完整", 400);
    const result = deleteSample(user, sampleId);
    return result.ok ? ok(result.data) : fail(result.code, result.message, result.status);
  }
  if (intent !== "node") return fail("VALIDATION_ERROR", "未知操作", 400);
  const sampleId = String(payload.sampleId ?? "");
  const code = String(payload.code ?? "");
  const actionName = String(payload.action ?? "");
  if (!sampleId || !code || !["complete", "reopen", "skip", "restore"].includes(actionName)) {
    return fail("VALIDATION_ERROR", "参数不完整", 400);
  }
  const result = updateSampleNode(user, sampleId, code, {
    action: actionName as "complete" | "reopen" | "skip" | "restore",
    ...(typeof payload.remark === "string" ? { remark: payload.remark } : {}),
  });
  return result.ok ? ok(result.data) : fail(result.code, result.message, result.status);
}

/* ------------------------------------------------------------------ 页面 */

type CreateSampleValues = {
  orgId?: string;
  itemNo: string;
  sampleType?: string;
  designer?: string;
  factory?: string;
  color?: string;
  imageUrl?: string;
  plannedSampleDate?: Dayjs | null;
  requiredSampleDate?: Dayjs | null;
};

type EditSampleValues = {
  orgId?: string;
  itemNo: string;
  sampleType?: string;
  designer?: string;
  factory?: string;
  color?: string;
  imageUrl?: string;
  plannedSampleDate?: Dayjs | null;
  requiredSampleDate?: Dayjs | null;
};

function editFormValues(detail: SampleDetailData, isAdmin: boolean): EditSampleValues {
  return {
    ...(isAdmin ? { orgId: detail.sample.orgId } : {}),
    itemNo: detail.sample.itemNo,
    sampleType: detail.sample.sampleType,
    designer: detail.sample.designer,
    factory: detail.sample.factory,
    color: detail.sample.color,
    imageUrl: detail.sample.imageUrl,
    plannedSampleDate: detail.sample.plannedSampleDate ? dayjs(detail.sample.plannedSampleDate) : null,
    requiredSampleDate: detail.sample.requiredSampleDate ? dayjs(detail.sample.requiredSampleDate) : null,
  };
}

type SampleActionData = {
  ok: boolean;
  data?: { notice?: string; sampleId?: string; id?: string; itemNo?: string; deleted?: boolean; updated?: boolean };
  error?: { message?: string };
};

export default function SamplesPage(): React.ReactElement {
  const data = useLoaderData<typeof loader>();
  const navigation = useNavigation();
  const busy = navigation.state !== "idle";
  const [params, setParams] = useSearchParams();
  const revalidator = useRevalidator();
  const fetcher = useFetcher<SampleActionData>();
  const { message } = AntdApp.useApp();
  const [importOpen, setImportOpen] = useState(false);
  const [dimensionsOpen, setDimensionsOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [createForm] = Form.useForm<CreateSampleValues>();
  const [editOpen, setEditOpen] = useState(false);
  const [editError, setEditError] = useState("");
  const [editForm] = Form.useForm<EditSampleValues>();
  const handledAction = useRef<SampleActionData | null>(null);

  const sampleId = params.get("sample");
  const detail = data.detail;
  const latestDetailRef = useRef(detail);
  latestDetailRef.current = detail;
  const paging = useServerTable(data.samples);

  useEffect(() => {
    if (!editOpen) return;
    const current = latestDetailRef.current;
    if (!current) return;
    // editForm 是页面级实例，弹窗卸载后 store 仍保留上一条样品的值（旧值优先于 initialValues），
    // 打开时必须先 resetFields 再显式回填当前样品。
    editForm.resetFields();
    editForm.setFieldsValue(editFormValues(current, data.me.role === "admin"));
    // 只随「打开」回填；detail 每次 loader 刷新都会变新对象，不能进依赖
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [editOpen, editForm]);

  const patch = (key: string, value: string | null): void => {
    const next = new URLSearchParams(params);
    if (key !== "sample") next.delete("page");
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: true });
  };

  useEffect(() => {
    if (fetcher.state !== "idle" || !fetcher.data || handledAction.current === fetcher.data) return;
    handledAction.current = fetcher.data;
    if (fetcher.data.ok) {
      if (fetcher.data.data?.notice) {
        void message.success(fetcher.data.data.notice);
      } else if (fetcher.data.data?.deleted) {
        void message.success("样品已删除");
        patch("sample", null);
      } else if (fetcher.data.data?.updated) {
        setEditOpen(false);
        setEditError("");
        void message.success("样品资料已更新");
      } else if (fetcher.data.data?.id) {
        void message.success(`样品 ${fetcher.data.data.itemNo ?? ""} 已创建`);
        setCreateOpen(false);
      } else {
        void message.success("节点已更新");
      }
    } else {
      const errorText = fetcher.data.error?.message ?? "操作失败";
      if (editOpen) setEditError(errorText);
      else void message.error(errorText);
    }
  }, [fetcher.state, fetcher.data, message, revalidator, editOpen]);

  const openEdit = (): void => {
    setEditError("");
    setEditOpen(true);
  };

  const submitUpdate = (values: EditSampleValues): void => {
    if (!detail) return;
    setEditError("");
    fetcher.submit(
      {
        intent: "update-sample",
        sampleId: detail.sample.id,
        ...(data.me.role === "admin" ? { orgId: values.orgId ?? "" } : {}),
        itemNo: values.itemNo,
        sampleType: values.sampleType ?? "",
        designer: values.designer ?? "",
        factory: values.factory ?? "",
        color: values.color ?? "",
        imageUrl: values.imageUrl ?? "",
        plannedSampleDate: values.plannedSampleDate ? values.plannedSampleDate.format("YYYY-MM-DD") : "",
        requiredSampleDate: values.requiredSampleDate ? values.requiredSampleDate.format("YYYY-MM-DD") : "",
      },
      { method: "post", encType: "application/json" },
    );
  };

  const submitCreate = (values: CreateSampleValues): void => {
    fetcher.submit(
      {
        intent: "create-sample",
        ...(data.me.role === "admin" ? { orgId: values.orgId ?? "" } : {}),
        itemNo: values.itemNo,
        sampleType: values.sampleType ?? "",
        designer: values.designer ?? "",
        factory: values.factory ?? "",
        color: values.color ?? "",
        imageUrl: values.imageUrl ?? "",
        plannedSampleDate: values.plannedSampleDate ? values.plannedSampleDate.format("YYYY-MM-DD") : "",
        requiredSampleDate: values.requiredSampleDate ? values.requiredSampleDate.format("YYYY-MM-DD") : "",
      },
      { method: "post", encType: "application/json" },
    );
  };

  const submitNode = (
    row: SampleRow,
    node: SampleNodeRow,
    actionName: "complete" | "reopen" | "skip" | "restore",
    remark?: string,
  ): void => {
    fetcher.submit(
      {
        intent: "node",
        sampleId: row.id,
        code: node.code,
        action: actionName,
        ...(remark !== undefined ? { remark } : {}),
      },
      { method: "post", encType: "application/json" },
    );
  };

  const submitDeleteSample = (row: SampleRow): void => {
    fetcher.submit({ intent: "delete-sample", sampleId: row.id }, { method: "post", encType: "application/json" });
  };

  const exportUrl = `/api/samples/export?${new URLSearchParams({
    ...(data.filters.dimension ? { dimension: data.filters.dimension } : {}),
    ...(data.filters.q ? { q: data.filters.q } : {}),
    ...(data.filters.orgId ? { orgId: data.filters.orgId } : {}),
  }).toString()}`;

  const groups = [{ id: "unclassified", name: "未分类" }, ...data.dimensions];
  const groupNames = new Map(groups.map((group) => [group.id, group.name]));
  const writing = fetcher.state !== "idle";
  const move = (id: string, dimensionId: string) => {
    void fetcher.submit({ intent: "move-dimension", sampleId: id, dimensionId }, { method: "post", encType: "application/json" });
  };
  const columns: TableColumnsType<SampleSummary> = [
    {
      title: "货号",
      dataIndex: "itemNo",
      key: "itemNo",
      width: 230,
      render: (value: string, row) => (
        <Flex align="center" gap={10}>
          <SampleImageThumb value={row.imageUrl} alt={value} />
          <Flex vertical gap={2}>
            <Typography.Text strong>{value}</Typography.Text>
            <Space size={4} wrap>
              {row.linkedOrderCount ? <Tag color="blue">{row.linkedOrderCount} 单</Tag> : <Tag>未关联</Tag>}
              {row.dimensionId !== "unclassified" && (
                <Tag color="cyan" style={{ whiteSpace: "normal", overflowWrap: "anywhere" }}>
                  {groupNames.get(row.dimensionId)}
                </Tag>
              )}
            </Space>
          </Flex>
        </Flex>
      ),
    },
    { title: "样品类型", dataIndex: "sampleType", key: "sampleType", width: 140 },
    { title: "设计师", dataIndex: "designer", key: "designer", width: 80 },
    { title: "工厂", dataIndex: "factory", key: "factory", width: 110 },
    { title: "跟进人", dataIndex: "trackerName", key: "trackerName", width: 90, render: (value: string) => value || "—" },
    { title: "颜色", dataIndex: "color", key: "color", width: 70 },
    {
      title: "打样 / 到样",
      key: "dates",
      width: 170,
      render: (_value, row) => (
        <Flex vertical>
          <Typography.Text type="secondary">安排 {row.plannedSampleDate || "—"}</Typography.Text>
          <Typography.Text type="secondary">要求 {row.requiredSampleDate || "—"}</Typography.Text>
        </Flex>
      ),
    },
    {
      title: "跟进进度",
      key: "progress",
      width: 160,
      render: (_value, row) => {
        const applicable = row.applicable;
        const percent = applicable ? Math.round((row.doneNodeCount * 100) / applicable) : 100;
        return (
          <Flex align="center" gap={8}>
            <Progress percent={percent} size="small" style={{ width: 90 }} />
            <Typography.Text type="secondary">
              {row.doneNodeCount}/{applicable}
            </Typography.Text>
          </Flex>
        );
      },
    },
    {
      title: "操作",
      key: "actions",
      width: 80,
      ellipsis: false,
      render: (_value, row) => (
        <Button type="link" size="small" onClick={() => patch("sample", row.id)}>
          详情 <RightOutlined />
        </Button>
      ),
    },
  ];

  const table = dataTable<SampleSummary>({ columns });

  return (
    <Flex vertical gap="large" className="page-stack">
      <PageHeader
        title="样品跟进"
        eyebrow="SAMPLE TRACKING"
        description="产品部导入《样品跟进流程》后逐节点推进；按货号和工厂关联销售跟单表，产品部勾选完成即同步到跟单推进。"
        help="一行 = 一个样品（货号 + 工厂）。产品部勾选完成节点后，所有关联跟单表会同步进度并通知导入人，无需销售额外确认。一张跟单可关联多个样品。高清图需填写路径或链接，截止日按到样后 5 个工作日；QA 按到样后 10 个工作日估算。"
        extra={
          <>
            <Button icon={<ReloadOutlined />} onClick={() => revalidator.revalidate()} loading={revalidator.state !== "idle"}>
              刷新
            </Button>
            <Button icon={<DownloadOutlined />} onClick={() => (window.location.href = exportUrl)} disabled={data.samples.total === 0}>
              导出
            </Button>
            {data.leadership ? null : (
              <>
                <Button icon={<FileExcelOutlined />} onClick={() => setImportOpen(true)}>
                  导入样品表
                </Button>
                <Button color="primary" variant="solid" icon={<PlusOutlined />} onClick={() => setCreateOpen(true)}>
                  新建样品
                </Button>
              </>
            )}
          </>
        }
      />

      <Card size="small">
        <Flex wrap gap="small" align="center">
          <Input.Search
            allowClear
            placeholder="货号 / 设计师 / 工厂 / 跟进人"
            style={{ width: 284, maxWidth: "100%" }}
            defaultValue={data.filters.q ?? ""}
            onSearch={(value) => patch("q", value.trim() || null)}
          />
          <Select
            aria-label="筛选样品维度"
            style={{ width: 170 }}
            value={data.filters.dimension ?? "all"}
            options={[{ value: "all", label: "全部维度" }, ...groups.map((group) => ({ value: group.id, label: group.name }))]}
            onChange={(value) => patch("dimension", value === "all" ? null : value)}
          />
          {data.organizations.length > 1 ? (
            <Select
              allowClear
              showSearch
              placeholder="所属组织"
              style={{ width: 200 }}
              {...(data.filters.orgId ? { value: data.filters.orgId } : {})}
              options={data.organizations.map((item) => ({ value: item.id, label: item.name }))}
              onChange={(value) => patch("orgId", (value as string | undefined) ?? null)}
            />
          ) : null}
          <Space size={6}>
            <Switch aria-label="维度看板" size="small" checked={data.board} onChange={(checked) => patch("board", checked ? "1" : null)} />
            维度看板
          </Space>
          <Button icon={<SettingOutlined />} onClick={() => setDimensionsOpen(true)}>
            {data.dimensions.length ? "管理维度" : "新建维度"}
          </Button>
          {data.board && (
            <Typography.Text type="secondary">
              共 {data.samples.total} 个样品 · 维度仅自己可见
              {data.dimensions.length && !data.filters.dimension ? " · 拖动样品更换维度" : ""}
            </Typography.Text>
          )}
        </Flex>
      </Card>

      <TaskDimensionManager action="/samples" open={dimensionsOpen} onClose={() => setDimensionsOpen(false)} dimensions={data.dimensions} />
      <Spin spinning={busy}>
        {data.board ? (
          <SampleBoard
            samples={data.samples.rows}
            groups={groups}
            filter={data.filters.dimension}
            busy={busy || writing}
            open={(id) => patch("sample", id)}
            move={move}
          />
        ) : (
          <Table<SampleSummary>
            {...table}
            rowKey="id"
            size="middle"
            dataSource={data.samples.rows}
            pagination={{ ...paging.pagination, showTotal: (total) => `共 ${total} 个样品` }}
            onChange={paging.onTableChange}
            locale={{ emptyText: <Empty description="还没有样品：产品部可导入《样品跟进流程》" /> }}
            onRow={(row) => ({ onClick: () => patch("sample", row.id) })}
          />
        )}
      </Spin>

      <Drawer
        open={Boolean(sampleId)}
        onClose={() => patch("sample", null)}
        size={960}
        title={detail ? `${detail.sample.itemNo}${detail.sample.designer ? ` · ${detail.sample.designer}` : ""}` : "样品详情"}
        destroyOnHidden
      >
        {detail ? (
          <SampleDetail
            key={detail.sample.id}
            detail={detail}
            busy={writing}
            trackers={data.trackers}
            onAssign={(trackerId) =>
              void fetcher.submit(
                { intent: "reassign", sampleId: detail.sample.id, previousId: detail.sample.trackerId, trackerId },
                { method: "post", encType: "application/json" },
              )
            }
            groups={groups}
            onMove={(dimensionId) => move(detail.sample.id, dimensionId)}
            onSubmit={submitNode}
            canDelete={data.canDeleteSample}
            onDelete={submitDeleteSample}
            onEdit={openEdit}
          />
        ) : busy ? (
          <Flex justify="center" align="center" style={{ minHeight: 240 }}>
            <Spin size="large" description="正在加载样品详情…">
              <div style={{ width: 200, height: 96 }} />
            </Spin>
          </Flex>
        ) : (
          <Empty description="样品不存在或不在你的可见范围" />
        )}
      </Drawer>

      {editOpen && detail ? (
        <Modal
          open
          title={`编辑样品资料 · ${detail.sample.itemNo}`}
          okText="保存修改"
          cancelText="取消"
          confirmLoading={fetcher.state !== "idle"}
          onCancel={() => {
            setEditOpen(false);
            setEditError("");
          }}
          onOk={() => editForm.submit()}
        >
          {editError ? <Alert type="error" showIcon title={editError} style={{ marginBottom: 16 }} /> : null}
          <Form<EditSampleValues>
            form={editForm}
            layout="vertical"
            onFinish={submitUpdate}
            initialValues={editFormValues(detail, data.me.role === "admin")}
          >
            {data.me.role === "admin" ? (
              <Form.Item name="orgId" label="所属组织" rules={[{ required: true, message: "请选择样品所属组织" }]}>
                <Select
                  options={(data.organizations.some((item) => item.id === detail.sample.orgId)
                    ? data.organizations
                    : [{ id: detail.sample.orgId, name: detail.sample.orgName || "当前组织" }, ...data.organizations]
                  ).map((item) => ({ value: item.id, label: item.name }))}
                  placeholder="请选择组织"
                />
              </Form.Item>
            ) : null}
            <Form.Item name="itemNo" label="货号" rules={[{ required: true, whitespace: true, message: "请输入货号" }]}>
              <Input placeholder="按货号和工厂区分，例如 TM-S-008" />
            </Form.Item>
            <Flex gap="middle">
              <Form.Item name="sampleType" label="样品类型" style={{ flex: 1 }}>
                <Input placeholder="自主开发 / 客户需求 + 客户名 / 工厂产品" />
              </Form.Item>
              <Form.Item name="designer" label="设计师" style={{ flex: 1 }}>
                <Input placeholder="设计师姓名" />
              </Form.Item>
            </Flex>
            <Flex gap="middle">
              <Form.Item name="factory" label="工厂" style={{ flex: 1 }}>
                <Input placeholder="工厂名称" />
              </Form.Item>
              <Form.Item name="color" label="颜色" style={{ flex: 1 }}>
                <Input placeholder="颜色" />
              </Form.Item>
            </Flex>
            <Flex gap="middle">
              <Form.Item name="plannedSampleDate" label="安排打样时间" style={{ flex: 1 }}>
                <DatePicker style={{ width: "100%" }} />
              </Form.Item>
              <Form.Item name="requiredSampleDate" label="要求到样时间" style={{ flex: 1 }}>
                <DatePicker style={{ width: "100%" }} />
              </Form.Item>
            </Flex>
            <Form.Item name="imageUrl" label="产品图片" tooltip="拖拽、点击或复制图片后 Ctrl+V 粘贴上传，保存后列表和详情直接显示预览">
              <SampleImageUpload sampleId={detail.sample.id} />
            </Form.Item>
            <Typography.Text type="secondary">
              修改货号或工厂会按新值重建自动关联的订单；修改要求到样时间会重算高清图、QA 的估算截止日。
            </Typography.Text>
          </Form>
        </Modal>
      ) : null}

      {importOpen && (
        <Suspense fallback={<Spin />}>
          <SampleTrackingImportDrawer
            open={importOpen}
            onClose={() => setImportOpen(false)}
            isAdmin={data.me.role === "admin"}
            organizations={data.organizations}
            onImported={() => revalidator.revalidate()}
          />
        </Suspense>
      )}

      <FormDrawer<CreateSampleValues>
        open={createOpen}
        title="新建样品"
        form={createForm}
        onCancel={() => setCreateOpen(false)}
        onFinish={submitCreate}
        submitting={fetcher.state !== "idle"}
        okText="创建样品"
        width={620}
        initialValues={data.me.role === "admin" && data.organizations[0] ? { orgId: data.organizations[0].id } : {}}
        formKey={createOpen ? "create" : "closed"}
        error={createOpen && fetcher.data && !fetcher.data.ok ? (fetcher.data.error?.message ?? "创建失败") : ""}
      >
        {data.me.role === "admin" ? (
          <Form.Item name="orgId" label="所属组织" rules={[{ required: true, message: "请选择样品所属组织" }]}>
            <Select options={data.organizations.map((item) => ({ value: item.id, label: item.name }))} placeholder="请选择组织" />
          </Form.Item>
        ) : null}
        <Form.Item name="itemNo" label="货号" rules={[{ required: true, message: "请输入货号" }]}>
          <Input placeholder="按货号和工厂区分，例如 TM-S-008" />
        </Form.Item>
        <Flex gap="middle">
          <Form.Item name="sampleType" label="样品类型" style={{ flex: 1 }}>
            <Input placeholder="自主开发 / 客户需求 + 客户名 / 工厂产品" />
          </Form.Item>
          <Form.Item name="designer" label="设计师" style={{ flex: 1 }}>
            <Input placeholder="设计师姓名" />
          </Form.Item>
        </Flex>
        <Flex gap="middle">
          <Form.Item name="factory" label="工厂" style={{ flex: 1 }}>
            <Input placeholder="工厂名称" />
          </Form.Item>
          <Form.Item name="color" label="颜色" style={{ flex: 1 }}>
            <Input placeholder="颜色" />
          </Form.Item>
        </Flex>
        <Flex gap="middle">
          <Form.Item name="plannedSampleDate" label="安排打样时间" style={{ flex: 1 }}>
            <DatePicker style={{ width: "100%" }} />
          </Form.Item>
          <Form.Item name="requiredSampleDate" label="要求到样时间" style={{ flex: 1 }}>
            <DatePicker style={{ width: "100%" }} />
          </Form.Item>
        </Flex>
        <Form.Item name="imageUrl" label="产品图片" tooltip="可拖拽、点击或复制图片后 Ctrl+V 粘贴上传，创建后列表和详情直接显示预览">
          <SampleImageUpload sampleId={null} />
        </Form.Item>
        <Typography.Text type="secondary">
          创建后会生成 11 个待跟进节点，并按货号和工厂自动关联已有订单；同组织内相同货号和工厂不可重复。
        </Typography.Text>
      </FormDrawer>
    </Flex>
  );
}

/* ------------------------------------------------------------------ 详情 */

function SampleLinkNodeRow({
  node,
  editable,
  busy,
  onSave,
}: {
  node: SampleNodeRow;
  editable: boolean;
  busy: boolean;
  onSave: (value: string) => void;
}): React.ReactElement {
  const [value, setValue] = useState(node.remark);
  useEffect(() => {
    setValue(node.remark);
  }, [node.remark]);
  const next = value.trim();
  const currentDone = node.status === "done";
  const nextDone = next.length > 0;
  const disableSave = !editable || busy || (next === node.remark.trim() && nextDone === currentDone);
  return (
    <Flex vertical gap={6} style={{ padding: "8px 0", borderBottom: "1px solid var(--ant-color-split)" }}>
      <Flex align="center" justify="space-between" gap="small" wrap>
        <Space size="small" wrap>
          <Typography.Text strong>{node.name}</Typography.Text>
          {node.dueDate ? <Typography.Text type="secondary">计划 {node.dueDate}</Typography.Text> : null}
        </Space>
        <Tag color={currentDone ? "success" : "default"}>{currentDone ? "已填写" : "待填写"}</Tag>
      </Flex>
      <Space.Compact style={{ width: "100%" }}>
        <Input
          value={value}
          disabled={!editable}
          placeholder="输入高清图路径或链接，例如 https://... 或 \\\\NAS\\图片\\a.jpg"
          onChange={(event) => setValue(event.target.value)}
          allowClear={editable}
        />
        <Button type="primary" loading={busy} disabled={disableSave} onClick={() => onSave(next)}>
          保存
        </Button>
      </Space.Compact>
      <SampleResourceLink value={node.remark} />
      <Typography.Text type="secondary">
        保存路径/链接后自动标记已完成，清空保存会恢复待跟进；高清图截止日按到样后 5 个工作日估算。
      </Typography.Text>
    </Flex>
  );
}

function SampleDetail({
  detail,
  trackers,
  onAssign,
  groups,
  onMove,
  busy,
  onSubmit,
  canDelete,
  onDelete,
  onEdit,
}: {
  detail: SampleDetailData;
  trackers: { value: string; label: string }[];
  onAssign: (trackerId: string) => void;
  groups: { id: string; name: string }[];
  onMove: (dimensionId: string) => void;
  busy: boolean;
  onSubmit: (row: SampleRow, node: SampleNodeRow, actionName: "complete" | "reopen" | "skip" | "restore", remark?: string) => void;
  canDelete: boolean;
  onDelete: (row: SampleRow) => void;
  onEdit: () => void;
}): React.ReactElement {
  const sample = detail.sample;
  const { modal } = AntdApp.useApp();
  const editable = sample.access.canEdit && !busy;
  const applicable = sample.nodes.filter((node) => node.status !== "skipped").length;

  const confirmAction = (title: string, content: string, run: () => void): void => {
    modal.confirm({ title, content, okText: "确认", cancelText: "取消", onOk: run });
  };

  return (
    <Flex vertical gap="middle">
      <Descriptions
        size="small"
        bordered
        column={2}
        title="基础信息"
        extra={
          sample.access.canEdit ? (
            <Button size="small" icon={<EditOutlined />} disabled={busy} onClick={onEdit}>
              编辑资料
            </Button>
          ) : null
        }
        items={[
          {
            key: "tracker",
            label: "跟进人",
            children: (
              <Space wrap>
                <Typography.Text strong>{sample.trackerName}</Typography.Text>
                {trackers.length > 0 && (
                  <Select
                    aria-label="改派跟进人"
                    placeholder="改派给…"
                    value={null}
                    disabled={!editable}
                    style={{ width: 150 }}
                    popupMatchSelectWidth={280}
                    showSearch={{ optionFilterProp: "label" }}
                    options={trackers}
                    onChange={(id: string) =>
                      confirmAction(
                        "确认改派跟进人",
                        `将「${sample.itemNo}」从 ${sample.trackerName} 改派给 ${trackers.find((item) => item.value === id)?.label}？已完成的节点会保留。`,
                        () => onAssign(id),
                      )
                    }
                  />
                )}
              </Space>
            ),
          },
          { key: "creator", label: "导入 / 新建人", children: sample.creatorName },
          ...(groups.length > 1
            ? [
                {
                  key: "dimension",
                  label: "个人维度",
                  span: 2,
                  children: (
                    <Select
                      aria-label="样品个人维度"
                      style={{ width: 200, maxWidth: "100%" }}
                      disabled={busy}
                      value={sample.dimensionId}
                      options={groups.map((group) => ({ value: group.id, label: group.name }))}
                      onChange={onMove}
                    />
                  ),
                },
              ]
            : []),
          { key: "itemNo", label: "货号", children: sample.itemNo },
          { key: "org", label: "所属组织", children: sample.orgName || "—" },
          { key: "type", label: "样品类型", children: sample.sampleType || "—" },
          { key: "designer", label: "设计师", children: sample.designer || "—" },
          { key: "factory", label: "工厂", children: sample.factory || "—" },
          { key: "color", label: "颜色", children: sample.color || "—" },
          { key: "planned", label: "安排打样时间", children: sample.plannedSampleDate || "—" },
          { key: "required", label: "要求到样时间", children: sample.requiredSampleDate || "—" },
          {
            key: "image",
            label: "产品图片",
            children: <SampleImagePreview value={sample.imageUrl} alt={sample.itemNo} />,
          },
          { key: "orders", label: "关联订单", children: `${sample.linkedOrderCount} 单` },
        ]}
      />
      <Progress percent={applicable ? Math.round((sample.doneNodeCount * 100) / applicable) : 100} />

      <Card
        size="small"
        title={`跟进节点（${sample.doneNodeCount}/${applicable}${sample.nodes.some((node) => node.status === "skipped") ? `，${sample.nodes.filter((node) => node.status === "skipped").length} 个不适用` : ""}）`}
      >
        <Flex vertical>
          {sample.nodes.map((node) => {
            if (node.code === "hd_photos") {
              return (
                <SampleLinkNodeRow
                  key={node.code}
                  node={node}
                  editable={editable}
                  busy={busy}
                  onSave={(value) => onSubmit(sample, node, value ? "complete" : "reopen", value)}
                />
              );
            }
            const tone = nodeTone(node);
            const meta = [
              node.dueDate ? `计划 ${node.dueDate}` : "",
              node.status === "done" && node.completedAt
                ? `${node.completedByName || "—"} · ${dayjs(node.completedAt).format("YYYY-MM-DD HH:mm")}`
                : "",
            ]
              .filter(Boolean)
              .join(" · ");
            const autoLine = node.code === "line_inspection";
            const lineNeeded = autoLine && node.remark.startsWith("需要");
            const lineWaived = autoLine && node.remark.startsWith("不需要");
            const displayTone = autoLine
              ? lineNeeded
                ? { label: "需要线验", color: "gold" }
                : lineWaived
                  ? { label: "不需要线验", color: "green" }
                  : tone
              : tone;
            return (
              <Flex key={node.code} vertical gap={4} style={{ padding: "8px 0", borderBottom: "1px solid var(--ant-color-split)" }}>
                <Flex align="center" justify="space-between" gap="small" wrap>
                  <Checkbox
                    checked={node.status === "done"}
                    disabled={!editable || node.status === "skipped" || autoLine}
                    onChange={(event) => {
                      const nextDone = event.target.checked;
                      confirmAction(
                        nextDone ? "确认完成节点" : "确认重开节点",
                        `确认将「${node.name}」标记为${nextDone ? "已完成" : "待跟进"}？${
                          nextDone ? "关联订单的跟单推进会自动同步为已完成。" : ""
                        }`,
                        () => onSubmit(sample, node, nextDone ? "complete" : "reopen"),
                      );
                    }}
                  >
                    <Typography.Text strong>{node.name}</Typography.Text>
                  </Checkbox>
                  <Flex align="center" gap={8}>
                    <Typography.Text type="secondary" style={{ width: 250, textAlign: "right" }}>
                      {meta || " "}
                    </Typography.Text>
                    <Tag color={displayTone.color}>{displayTone.label}</Tag>
                    {editable && !autoLine ? (
                      <Dropdown
                        trigger={["click"]}
                        menu={{
                          items: [{ key: "skip", label: node.status === "skipped" ? "恢复为待办" : "标记不适用" }],
                          onClick: ({ key }) => {
                            if (key !== "skip") return;
                            confirmAction(
                              node.status === "skipped" ? "确认恢复节点" : "确认标记不适用",
                              node.status === "skipped"
                                ? `确认将「${node.name}」恢复为待办？`
                                : `确认将「${node.name}」标记为不适用？不适用节点不计入完成进度。`,
                              () => onSubmit(sample, node, node.status === "skipped" ? "restore" : "skip"),
                            );
                          },
                        }}
                      >
                        <Button type="text" size="small" icon={<MoreOutlined />} aria-label="更多操作" />
                      </Dropdown>
                    ) : null}
                  </Flex>
                </Flex>
                {node.remark ? <Typography.Text type="secondary">备注：{node.remark}</Typography.Text> : null}
              </Flex>
            );
          })}
          <Typography.Text type="secondary" style={{ marginTop: 8 }}>
            「是否需要线验」由同货号工厂交期最早的首单自动决定：首单线验完成前为「需要」，完成后自动变为「不需要」；其余节点由产品部手动跟进。
          </Typography.Text>
        </Flex>
      </Card>

      <Card size="small" title={`关联订单（${detail.orders.length}）`}>
        {detail.orders.length ? (
          <Table
            size="small"
            rowKey="orderId"
            pagination={false}
            dataSource={detail.orders}
            columns={[
              {
                title: "客户合同号",
                dataIndex: "contract",
                key: "contract",
                width: 160,
                render: (value: string, row) => (
                  <Space size={4}>
                    <span>{value}</span>
                    {row.isFirst ? <Tag color="gold">首单</Tag> : null}
                  </Space>
                ),
              },
              { title: "工厂交期", dataIndex: "factoryDue", key: "factoryDue", width: 110, render: (value: string | null) => value ?? "—" },
              { title: "工厂", dataIndex: "factory", key: "factory", width: 110, render: (value: string) => value || "—" },
              { title: "客户", dataIndex: "customerName", key: "customerName", width: 100, render: (value: string) => value || "—" },
              { title: "跟单员", dataIndex: "trackerName", key: "trackerName", width: 90, render: (value: string) => value || "—" },
              { title: "组织", dataIndex: "orgName", key: "orgName", width: 130 },
              {
                title: "订单内完成",
                key: "done",
                width: 110,
                render: (_value, row) => (
                  <Tag color={row.doneCount === row.totalCount ? "green" : "default"}>
                    {row.doneCount}/{row.totalCount}
                  </Tag>
                ),
              },
              {
                title: "操作",
                key: "actions",
                width: 100,
                ellipsis: false,
                render: (_value, row) => (
                  <a href={`/orders?order=${row.orderId}`}>
                    打开订单 <RightOutlined />
                  </a>
                ),
              },
            ]}
          />
        ) : (
          <Typography.Text type="secondary">还没有同货号的跟单表；跟单表导入时填写货号后会自动关联。</Typography.Text>
        )}
      </Card>

      {canDelete ? (
        <Card size="small" title="危险操作">
          <Flex justify="space-between" align="center" gap="middle" wrap>
            <Typography.Text type="secondary">删除样品会同时删除全部节点、操作记录和订单关联，且无法恢复。</Typography.Text>
            <Button
              danger
              disabled={busy}
              onClick={() =>
                modal.confirm({
                  title: "确认删除样品？",
                  content: `将删除样品「${sample.itemNo}」及其全部节点和订单关联，无法恢复。`,
                  okText: "删除",
                  okButtonProps: { danger: true },
                  cancelText: "取消",
                  onOk: () => onDelete(sample),
                })
              }
            >
              删除样品
            </Button>
          </Flex>
        </Card>
      ) : null}

      <Card size="small" title="操作记录">
        {detail.events.length ? (
          <Flex vertical gap={4}>
            {detail.events.slice(0, 20).map((event) => (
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

      {sample.access.readOnly ? <Alert type="info" showIcon title="领导组只读：可查看全部样品与关联订单，不能修改节点。" /> : null}
      {!sample.access.canEdit && !sample.access.readOnly ? (
        <Alert type="info" showIcon title={`这是 ${sample.orgName} 的样品，你只能查看与自己订单关联的进度。`} />
      ) : null}
    </Flex>
  );
}
