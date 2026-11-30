import type React from "react";
import { useEffect, useState } from "react";
import { Alert, App as AntdApp, Button, Drawer, Flex, Select, Space, Table, Tag, Typography, Upload } from "antd";
import { DownloadOutlined, InboxOutlined } from "@ant-design/icons";

type OrgOption = { id: string; name: string };

type PreviewRow = {
  row: number;
  contract: string;
  factory: string;
  salesperson: string;
  salespersonMatched: boolean;
  customer: string;
  factoryDue: string | null;
  customerEtd: string | null;
  nodesDone: number;
  nodesTotal: number;
  conflictOrg: string | null;
  errors: string[];
  warnings: string[];
};

type Preview = {
  sheetName: string;
  headerRow: number | null;
  totalRows: number;
  validRows: number;
  invalidRows: number;
  missingColumns: string[];
  warnings: string[];
  errors: string[];
  /** 管理员关闭协作审核：冲突行确认后直接并入 */
  autoApprove: boolean;
  rows: PreviewRow[];
  failures: Array<{ row: number; reasons: string[] }>;
};

type ImportResult = {
  batchId: string;
  sheetName: string;
  totalRows: number;
  successRows: number;
  failedRows: number;
  createdOrders: number;
  updatedOrders: number;
  collaborationRequests: number;
  failures: Array<{ row: number; reasons: string[] }>;
  warnings: string[];
  duplicateFile: boolean;
};

type Envelope<T> = { ok?: boolean; data?: T; error?: { message?: string } };

/**
 * 跟单表导入抽屉：上传亿星导出的 .xls / .xlsx → 服务端预检（缺列 / 日期非法 / 主键重复）
 * → 确认后按 50 单一批写入。校验失败的行不会写入，但会带着行号与原因返回。
 */
export function OrderTrackingImportDrawer({
  open,
  onClose,
  isAdmin,
  organizations,
  onImported,
}: {
  open: boolean;
  onClose: () => void;
  isAdmin: boolean;
  organizations: OrgOption[];
  onImported: () => void;
}): React.ReactElement {
  const { message } = AntdApp.useApp();
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [orgId, setOrgId] = useState(organizations[0]?.id ?? "");

  // 组织列表可能在抽屉挂载后才到（例如管理员从子页面打开）：默认选中第一个，避免预览被当成“未选组织”
  useEffect(() => {
    if (!orgId && organizations.length) setOrgId(organizations[0]!.id);
  }, [organizations, orgId]);

  const reset = (): void => {
    setFile(null);
    setPreview(null);
    setResult(null);
    setError("");
    setLoading(false);
    setOrgId(organizations[0]?.id ?? "");
  };
  const close = (): void => {
    reset();
    onClose();
  };

  const post = async (selected: File, confirm: boolean): Promise<Envelope<Preview | ImportResult> | null> => {
    const form = new FormData();
    form.append("file", selected);
    // 预检也需要组织：管理员按组织匹配销售员账号，缺组织会被服务端判成“未选择组织”
    if (orgId) form.append("orgId", orgId);
    if (confirm) form.append("confirm", "1");
    const response = await fetch("/api/orders/import", { method: "POST", body: form });
    return (await response.json().catch(() => null)) as Envelope<Preview | ImportResult> | null;
  };

  const choose = async (selected: File): Promise<void> => {
    setFile(selected);
    setPreview(null);
    setResult(null);
    setError("");
    setLoading(true);
    try {
      const payload = await post(selected, false);
      if (!payload?.ok || !payload.data) {
        setError(payload?.error?.message ?? "解析失败，请确认文件是亿星导出的跟单表");
        return;
      }
      setPreview(payload.data as Preview);
    } catch {
      setError("网络异常，请稍后重试");
    } finally {
      setLoading(false);
    }
  };

  const confirmImport = async (): Promise<void> => {
    if (!file || !preview) return;
    if (isAdmin && !orgId) {
      setError("请选择订单所属组织");
      return;
    }
    setLoading(true);
    setError("");
    try {
      const payload = await post(file, true);
      if (!payload?.ok || !payload.data) {
        setError(payload?.error?.message ?? "导入失败，请稍后重试");
        return;
      }
      const imported = payload.data as ImportResult;
      setResult(imported);
      setPreview(null);
      void message.success(
        `导入完成：成功 ${imported.successRows} 行，失败 ${imported.failedRows} 行${
          imported.collaborationRequests ? `，协作处理 ${imported.collaborationRequests} 行` : ""
        }`,
      );
      onImported();
      if (!imported.failedRows) close();
    } catch {
      setError("网络异常，请稍后重试");
    } finally {
      setLoading(false);
    }
  };

  const columns = [
    { title: "行号", dataIndex: "row", key: "row", width: 70 },
    { title: "客户合同号", dataIndex: "contract", key: "contract", width: 130 },
    { title: "工厂", dataIndex: "factory", key: "factory", width: 110 },
    {
      title: "销售员",
      dataIndex: "salesperson",
      key: "salesperson",
      width: 150,
      render: (value: string, row: PreviewRow) =>
        value ? (
          <Space size={4}>
            <span>{value}</span>
            <Tag color={row.salespersonMatched ? "green" : "default"}>{row.salespersonMatched ? "已关联" : "未匹配"}</Tag>
          </Space>
        ) : (
          "—"
        ),
    },
    { title: "客户", dataIndex: "customer", key: "customer", width: 100 },
    { title: "工厂交期", dataIndex: "factoryDue", key: "factoryDue", width: 100, render: (value: string | null) => value ?? "—" },
    { title: "客户ETD", dataIndex: "customerEtd", key: "customerEtd", width: 100, render: (value: string | null) => value ?? "—" },
    {
      title: "节点",
      key: "nodes",
      width: 90,
      render: (_value: unknown, row: PreviewRow) => `${row.nodesDone}/${row.nodesTotal}`,
    },
    {
      title: "校验",
      key: "issues",
      width: 260,
      render: (_value: unknown, row: PreviewRow) =>
        row.errors.length ? (
          <Typography.Text type="danger">{row.errors.join("；")}</Typography.Text>
        ) : row.conflictOrg ? (
          <Typography.Text type="warning">
            {`合同已由「${row.conflictOrg}」导入，确认后${preview?.autoApprove ? "将自动并入协作" : "将提交协作申请"}`}
          </Typography.Text>
        ) : row.warnings.length ? (
          <Typography.Text type="warning">{row.warnings.join("；")}</Typography.Text>
        ) : (
          <Tag color="green">可导入</Tag>
        ),
    },
  ];

  return (
    <Drawer
      open={open}
      onClose={close}
      size={1000}
      title="导入跟单表"
      footer={
        <Flex justify="flex-end" gap="small">
          <Button onClick={close} disabled={loading}>
            取消
          </Button>
          <Button color="primary" variant="solid" loading={loading} disabled={!preview || preview.validRows === 0} onClick={confirmImport}>
            确认导入
          </Button>
        </Flex>
      }
    >
      <Flex vertical gap="middle">
        <Flex justify="space-between" align="start" gap="middle" wrap>
          <Typography.Text type="secondary">
            上传亿星系统导出的《跟单跟进表》（.xls / .xlsx）：第一行分组表头、第二行字段名、第 3 行起是数据。
            导入前会校验缺列、日期非法与主键重复，失败行会带上行号与原因；确认后按每批 50 单写入。 节点状态按源表「y / 空 /
            备注文本」生成，客户合同 ETD 与工厂合同交货期分别独立入库。
          </Typography.Text>
          <Button icon={<DownloadOutlined />} href="/api/orders/template">
            下载跟单表模板
          </Button>
        </Flex>

        {isAdmin ? (
          <Space align="center">
            <Typography.Text>订单所属组织</Typography.Text>
            <Select
              style={{ width: 220 }}
              value={orgId}
              onChange={(value: string) => {
                setOrgId(value);
                setError("");
              }}
              options={organizations.map((item) => ({ value: item.id, label: item.name }))}
              placeholder="请选择组织"
            />
          </Space>
        ) : null}

        {error ? <Alert type="error" showIcon title={error} /> : null}

        <Upload.Dragger
          accept=".xls,.xlsx"
          maxCount={1}
          showUploadList={false}
          disabled={loading}
          beforeUpload={(selected) => {
            void choose(selected as File);
            return false;
          }}
        >
          <p className="ant-upload-drag-icon">
            <InboxOutlined />
          </p>
          <p className="ant-upload-text">点击或拖拽跟单表到这里</p>
          <p className="ant-upload-hint">{file ? `已选择：${file.name}` : "支持 .xls / .xlsx，解析后先预检，确认后才写入"}</p>
        </Upload.Dragger>

        {preview ? (
          <>
            <Flex wrap gap="small" align="center">
              <Tag>工作表 {preview.sheetName}</Tag>
              <Tag>表头第 {preview.headerRow ?? "—"} 行</Tag>
              <Tag color="blue">共 {preview.totalRows} 行</Tag>
              <Tag color="green">可导入 {preview.validRows}</Tag>
              <Tag color={preview.invalidRows ? "red" : "default"}>失败 {preview.invalidRows}</Tag>
            </Flex>
            {preview.missingColumns.length ? (
              <Alert type="warning" showIcon title={`缺少订单字段：${preview.missingColumns.join("、")}`} />
            ) : null}
            {preview.warnings.length ? <Alert type="info" showIcon title={preview.warnings.join("；")} /> : null}
            {preview.errors.length ? <Alert type="error" showIcon title={preview.errors.join("；")} /> : null}
            <Table<PreviewRow>
              rowKey="row"
              size="small"
              columns={columns}
              dataSource={preview.rows}
              pagination={{ pageSize: 10, showSizeChanger: false }}
              scroll={{ x: 1000, y: 380 }}
            />
          </>
        ) : null}

        {result ? (
          <Flex vertical gap="small">
            <Alert
              type={result.failedRows ? "warning" : "success"}
              showIcon
              title={`导入完成：成功 ${result.successRows} 行（新建 ${result.createdOrders} 单 / 更新 ${result.updatedOrders} 单），失败 ${result.failedRows} 行${
                result.collaborationRequests ? `，协作处理 ${result.collaborationRequests} 行` : ""
              }`}
              {...(result.warnings.length
                ? { description: <Typography.Text type="secondary">{result.warnings.join("；")}</Typography.Text> }
                : {})}
            />
            {result.failures.length ? (
              <Table<{ row: number; reasons: string[] }>
                rowKey="row"
                size="small"
                pagination={false}
                dataSource={result.failures}
                columns={[
                  { title: "行号", dataIndex: "row", key: "row", width: 80 },
                  { title: "失败原因", key: "reasons", render: (_value, row) => row.reasons.join("；") },
                ]}
              />
            ) : null}
          </Flex>
        ) : null}
      </Flex>
    </Drawer>
  );
}
