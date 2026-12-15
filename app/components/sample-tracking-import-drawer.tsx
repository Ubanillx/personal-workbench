import type React from "react";
import { useEffect, useState } from "react";
import { Alert, App as AntdApp, Button, Drawer, Flex, Select, Space, Table, Tag, Typography, Upload } from "antd";
import { DownloadOutlined, InboxOutlined } from "@ant-design/icons";

type OrgOption = { id: string; name: string };

type PreviewRow = {
  row: number;
  itemNo: string;
  sampleType: string;
  designer: string;
  factory: string;
  color: string;
  nodesDone: number;
  nodesTotal: number;
  existing: boolean;
  linkedOrders: number;
  errors: string[];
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
  rows: PreviewRow[];
  failures: Array<{ row: number; reasons: string[] }>;
  duplicateFile: boolean;
};

type ImportResult = {
  batchId: string;
  sheetName: string;
  totalRows: number;
  successRows: number;
  failedRows: number;
  createdSamples: number;
  updatedSamples: number;
  linkedOrders: number;
  failures: Array<{ row: number; reasons: string[] }>;
  warnings: string[];
  duplicateFile: boolean;
};

type Envelope<T> = { ok?: boolean; data?: T; error?: { message?: string } };

/** 产品部样品表导入：上传 → 预检（缺列 / 日期非法 / 货号重复）→ 确认写入并关联同货号订单 */
export function SampleTrackingImportDrawer({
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
    if (orgId) form.append("orgId", orgId);
    if (confirm) form.append("confirm", "1");
    const response = await fetch("/api/samples/import", { method: "POST", body: form });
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
        setError(payload?.error?.message ?? "解析失败，请确认文件是《样品跟进流程》");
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
      setError("请选择样品所属组织");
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
      void message.success(`导入完成：成功 ${imported.successRows} 行，失败 ${imported.failedRows} 行`);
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
    { title: "货号", dataIndex: "itemNo", key: "itemNo", width: 130 },
    { title: "样品类型", dataIndex: "sampleType", key: "sampleType", width: 150 },
    { title: "设计师", dataIndex: "designer", key: "designer", width: 100 },
    { title: "工厂", dataIndex: "factory", key: "factory", width: 120 },
    { title: "颜色", dataIndex: "color", key: "color", width: 90 },
    {
      title: "节点",
      key: "nodes",
      width: 90,
      render: (_value: unknown, row: PreviewRow) => `${row.nodesDone}/${row.nodesTotal}`,
    },
    {
      title: "处理",
      key: "existing",
      width: 150,
      render: (_value: unknown, row: PreviewRow) => (
        <Space size={4} wrap>
          <Tag color={row.existing ? "blue" : "green"}>{row.existing ? "更新" : "新建"}</Tag>
          {row.linkedOrders ? <Tag color="purple">关联 {row.linkedOrders} 单</Tag> : null}
        </Space>
      ),
    },
    {
      title: "校验",
      key: "issues",
      width: 240,
      render: (_value: unknown, row: PreviewRow) =>
        row.errors.length ? <Typography.Text type="danger">{row.errors.join("；")}</Typography.Text> : <Tag color="green">可导入</Tag>,
    },
  ];

  return (
    <Drawer
      open={open}
      onClose={close}
      size={1000}
      title="导入样品跟进表"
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
            上传产品部《样品跟进流程》（.xls / .xlsx）：第一行分组表头、第二行字段名、第 3 行起是数据。
            货号必填，同组织内按货号和工厂区分样品；同货号同工厂自动关联销售跟单表。节点状态按「y / 空 /
            备注文本」生成，重复导入按「只补不回退」更新。
          </Typography.Text>
          <Button icon={<DownloadOutlined />} href="/api/samples/template">
            下载样品表模板
          </Button>
        </Flex>

        {isAdmin ? (
          <Space align="center">
            <Typography.Text>样品所属组织</Typography.Text>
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
          <p className="ant-upload-text">点击或拖拽样品跟进表到这里</p>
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
              <Alert type="warning" showIcon title={`缺少字段：${preview.missingColumns.join("、")}`} />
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
              title={`导入完成：成功 ${result.successRows} 行（新建 ${result.createdSamples} / 更新 ${result.updatedSamples}），失败 ${result.failedRows} 行，关联订单 ${result.linkedOrders} 条`}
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
