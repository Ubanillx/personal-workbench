import type React from "react";
import { useState } from "react";
import { Alert, App as AntdApp, Button, Drawer, Flex, Input, Select, Space, Table, Tag, Typography, Upload } from "antd";
import { DownloadOutlined, InboxOutlined } from "@ant-design/icons";
import type { Organization } from "../../../shared/types/domain";

type PreviewRow = {
  row: number;
  name: string;
  email: string;
  username: string;
  department: string;
  role: "member" | "manager";
  orgId: string | null;
  orgName: string | null;
  action: "create" | "exists" | "error";
  reasons: string[];
};

type Preview = {
  sheetName: string;
  headerRow: number;
  totalRows: number;
  validRows: number;
  existingRows: number;
  invalidRows: number;
  missingColumns: string[];
  errors: string[];
  unmatchedDepartments: string[];
  organizations: { id: string; name: string }[];
  rows: PreviewRow[];
};

type Result = {
  created: number;
  skipped: number;
  failed: number;
  accounts: { row: number; username: string; name: string; orgName: string }[];
  failures: { row: number; reasons: string[] }[];
};

const ACTION_TAG: Record<PreviewRow["action"], { color: string; label: string }> = {
  create: { color: "green", label: "可导入" },
  exists: { color: "blue", label: "已存在，跳过" },
  error: { color: "red", label: "有问题" },
};

/**
 * 成员批量导入抽屉（仅管理员）：上传 .xlsx / .csv → 服务端预检 → 部门映射 → 确认创建账号。
 * 用户名取邮箱 @ 前的小写部分；初始密码由管理员统一填写，账号首次登录必须修改。
 */
export function MemberImportDrawer({
  open,
  onClose,
  organizations,
  onImported,
}: {
  open: boolean;
  onClose: () => void;
  organizations: Organization[];
  onImported: () => void;
}): React.ReactElement {
  const { message } = AntdApp.useApp();
  const [file, setFile] = useState<File | null>(null);
  const [password, setPassword] = useState("");
  const [defaultOrgId, setDefaultOrgId] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [result, setResult] = useState<Result | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  const reset = (): void => {
    setFile(null);
    setPassword("");
    setDefaultOrgId("");
    setPreview(null);
    setMapping({});
    setResult(null);
    setError("");
    setLoading(false);
  };
  const close = (): void => {
    reset();
    onClose();
  };

  const post = async (
    selected: File,
    confirm: boolean,
    mappingArg: Record<string, string>,
  ): Promise<{ ok?: boolean; data?: unknown; error?: { message?: string } } | null> => {
    const form = new FormData();
    form.append("file", selected);
    if (password) form.append("password", password);
    if (defaultOrgId) form.append("orgId", defaultOrgId);
    if (Object.keys(mappingArg).length) form.append("mapping", JSON.stringify(mappingArg));
    if (confirm) form.append("confirm", "1");
    const response = await fetch("/api/members/import", { method: "POST", body: form });
    return (await response.json().catch(() => null)) as { ok?: boolean; data?: unknown; error?: { message?: string } } | null;
  };

  const previewWith = async (selected: File, mappingArg: Record<string, string>): Promise<void> => {
    setError("");
    setResult(null);
    setLoading(true);
    try {
      const payload = await post(selected, false, mappingArg);
      if (!payload?.ok || !payload.data) {
        setPreview(null);
        setError(payload?.error?.message ?? "解析失败，请稍后重试");
        return;
      }
      setPreview(payload.data as Preview);
    } catch {
      setError("网络异常，请稍后重试");
    } finally {
      setLoading(false);
    }
  };

  const chooseFile = (selected: File): void => {
    setFile(selected);
    setMapping({});
    void previewWith(selected, {});
  };

  const mapDepartment = (department: string, orgId: string | undefined): void => {
    const next = { ...mapping };
    if (orgId) next[department] = orgId;
    else delete next[department];
    setMapping(next);
    if (file) void previewWith(file, next);
  };

  const confirmImport = async (): Promise<void> => {
    if (!file || !preview) return;
    if (password.length < 8) {
      setError("初始密码至少 8 位");
      return;
    }
    setLoading(true);
    setError("");
    try {
      const payload = await post(file, true, mapping);
      if (!payload?.ok || !payload.data) {
        setError(payload?.error?.message ?? "导入失败，请稍后重试");
        return;
      }
      const data = payload.data as Result;
      setResult(data);
      void message.success(`已创建 ${data.created} 个账号`);
      onImported();
    } catch {
      setError("网络异常，请稍后重试");
    } finally {
      setLoading(false);
    }
  };

  const activeOrganizations = organizations.filter((org) => org.status === "active");
  const canConfirm = Boolean(preview && preview.validRows > 0 && password.length >= 8 && !loading);
  const columns = [
    { title: "行", dataIndex: "row", key: "row", width: 56 },
    { title: "姓名", dataIndex: "name", key: "name", width: 100, ellipsis: true },
    { title: "邮箱", dataIndex: "email", key: "email", width: 190, ellipsis: true },
    {
      title: "用户名",
      dataIndex: "username",
      key: "username",
      width: 120,
      render: (value: string) => <Typography.Text code>{value || "—"}</Typography.Text>,
    },
    { title: "部门", dataIndex: "department", key: "department", width: 110, ellipsis: true, render: (value: string) => value || "—" },
    {
      title: "组织",
      key: "orgName",
      width: 120,
      render: (_value: unknown, row: PreviewRow) => row.orgName ?? <Typography.Text type="danger">未匹配</Typography.Text>,
    },
    {
      title: "角色",
      dataIndex: "role",
      key: "role",
      width: 80,
      render: (value: PreviewRow["role"]) => (
        <Tag color={value === "manager" ? "purple" : "default"}>{value === "manager" ? "管理者" : "成员"}</Tag>
      ),
    },
    {
      title: "状态",
      key: "action",
      width: 220,
      render: (_value: unknown, row: PreviewRow) => (
        <Space size={4} wrap>
          <Tag color={ACTION_TAG[row.action].color}>{ACTION_TAG[row.action].label}</Tag>
          {row.reasons.length ? (
            <Typography.Text type={row.action === "error" ? "danger" : "secondary"}>{row.reasons.join("；")}</Typography.Text>
          ) : null}
        </Space>
      ),
    },
  ];

  return (
    <Drawer
      open={open}
      onClose={close}
      size={1000}
      title="批量导入成员"
      footer={
        <Flex justify="flex-end" gap="small">
          {result ? (
            <Button color="primary" variant="solid" onClick={close}>
              完成
            </Button>
          ) : (
            <>
              <Button onClick={close} disabled={loading}>
                取消
              </Button>
              <Button color="primary" variant="solid" onClick={() => void confirmImport()} loading={loading} disabled={!canConfirm}>
                确认导入
              </Button>
            </>
          )}
        </Flex>
      }
    >
      <Flex vertical gap="middle">
        <Typography.Text type="secondary">
          上传 .xlsx / .csv 名单，至少包含「姓名」「邮箱」两列；「部门」列按组织名称匹配（精确名称，或唯一后缀，如 销售一部 →
          户外销售一部），匹配不上可手动指定。「角色」列填 成员 / 管理者；只填「职位」时，销售经理、主管默认给管理者权限。 用户名取邮箱 @
          前的小写部分，系统中已存在的账号自动跳过。
        </Typography.Text>
        <Typography.Link href="/api/members/template" download>
          <DownloadOutlined /> 下载导入模板
        </Typography.Link>

        <Flex gap="middle" wrap>
          <Space align="center">
            <Typography.Text>初始密码</Typography.Text>
            <Input.Password
              value={password}
              style={{ width: 240 }}
              autoComplete="new-password"
              placeholder="至少 8 位"
              onChange={(event) => setPassword(event.target.value)}
            />
          </Space>
          <Space align="center">
            <Typography.Text>默认组织</Typography.Text>
            <Select
              allowClear
              style={{ width: 220 }}
              value={defaultOrgId || undefined}
              placeholder="可选：部门列为空时使用"
              options={activeOrganizations.map((org) => ({ value: org.id, label: org.name }))}
              onChange={(value: string | undefined) => {
                setDefaultOrgId(value ?? "");
                if (file) void previewWith(file, mapping);
              }}
            />
          </Space>
        </Flex>
        <Typography.Text type="secondary" style={{ marginTop: -8 }}>
          所有新账号统一使用这个初始密码，首次登录必须修改；系统只保存密码哈希，不会回显密码。
        </Typography.Text>

        {error ? <Alert type="error" showIcon title={error} /> : null}

        {result ? (
          <>
            <Alert
              type="success"
              showIcon
              title={`已创建 ${result.created} 个账号，跳过 ${result.skipped} 个已存在账号，${result.failed} 行未导入`}
              description="请把初始密码转告成员，并提醒首次登录先修改密码。"
            />
            <Table
              size="small"
              rowKey="username"
              pagination={false}
              scroll={{ y: 260 }}
              dataSource={result.accounts}
              columns={[
                { title: "行", dataIndex: "row", key: "row", width: 60 },
                { title: "姓名", dataIndex: "name", key: "name" },
                {
                  title: "用户名",
                  dataIndex: "username",
                  key: "username",
                  render: (value: string) => <Typography.Text code>{value}</Typography.Text>,
                },
                { title: "组织", dataIndex: "orgName", key: "orgName" },
              ]}
            />
            {result.failures.length ? (
              <Alert
                type="warning"
                showIcon
                title={`${result.failures.length} 行未导入`}
                description={result.failures.map((item) => `第 ${item.row} 行：${item.reasons.join("；")}`).join("；")}
              />
            ) : null}
          </>
        ) : (
          <>
            <Upload.Dragger
              accept=".xlsx,.csv"
              maxCount={1}
              showUploadList={false}
              disabled={loading}
              beforeUpload={(selected) => {
                chooseFile(selected as File);
                return false;
              }}
            >
              <p className="ant-upload-drag-icon">
                <InboxOutlined />
              </p>
              <p className="ant-upload-text">点击或拖拽成员名单到这里</p>
              <p className="ant-upload-hint">{file ? `已选择：${file.name}` : "解析后先预览，确认后才创建账号"}</p>
            </Upload.Dragger>

            {preview ? (
              <>
                <Typography.Text>
                  工作表「{preview.sheetName}」共 {preview.totalRows} 行 · 可导入 {preview.validRows} · 已存在 {preview.existingRows} ·
                  有问题 {preview.invalidRows}
                </Typography.Text>
                {preview.errors.length ? <Alert type="warning" showIcon title={preview.errors.join("；")} /> : null}
                {preview.unmatchedDepartments.length ? (
                  <Flex vertical gap="small">
                    <Alert type="warning" showIcon title="这些部门没有匹配到组织，请手动选择（选择后会自动重新预览）" />
                    <Space wrap>
                      {preview.unmatchedDepartments.map((department) => (
                        <Space key={department} size={4}>
                          <Typography.Text>{department}</Typography.Text>
                          <Select
                            style={{ width: 220 }}
                            placeholder="选择组织"
                            value={mapping[department]}
                            options={preview.organizations.map((org) => ({ value: org.id, label: org.name }))}
                            onChange={(value: string | undefined) => mapDepartment(department, value)}
                          />
                        </Space>
                      ))}
                    </Space>
                  </Flex>
                ) : null}
                <Table<PreviewRow>
                  rowKey="row"
                  size="small"
                  columns={columns}
                  dataSource={preview.rows}
                  pagination={false}
                  scroll={{ x: 1000, y: 360 }}
                />
              </>
            ) : null}
          </>
        )}
      </Flex>
    </Drawer>
  );
}
