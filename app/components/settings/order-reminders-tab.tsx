import type React from "react";
import { useEffect, useState } from "react";
import { Alert, Button, Card, Flex, Select, Switch, Table, Tag, Typography, type TableProps } from "antd";
import dayjs from "dayjs";
import type { ReminderPolicyRow } from "../../lib/order-tracking/reminder-policies.server";

/**
 * 「跟单提醒」设置：按组织、按节点类型配置提醒日与推送。
 *
 * 权限：管理员可切换组织；组织管理者固定本组织（服务端同样校验）。
 * 提醒日是「距截止日的天数」：0 = 当天，7 = 提前 7 天；可多选，例如 7/3/1/0
 * 表示提前 7/3/1 天与当天各提醒一次。
 */

type EditedRow = {
  nodeCode: string;
  enabled: boolean;
  offsets: number[];
  push: boolean;
};

type Props = {
  isAdmin: boolean;
  currentOrg: { id: string; name: string } | null;
  orgOptions: { value: string; label: string }[];
  rows: ReminderPolicyRow[];
  onSelectOrg: (orgId: string) => void;
  post: (payload: Record<string, unknown>) => void;
  busy: boolean;
};

const OFFSET_CHOICES = Array.from({ length: 31 }, (_, index) => index);

function offsetLabel(day: number): string {
  return day === 0 ? "当天" : `提前 ${day} 天`;
}

function toEdited(rows: ReminderPolicyRow[]): EditedRow[] {
  return rows.map((row) => ({ nodeCode: row.nodeCode, enabled: row.enabled, offsets: row.offsets, push: row.push }));
}

export function OrderRemindersTab({ isAdmin, currentOrg, orgOptions, rows, onSelectOrg, post, busy }: Props): React.ReactElement {
  const [edited, setEdited] = useState<EditedRow[]>(() => toEdited(rows));

  useEffect(() => {
    setEdited(toEdited(rows));
  }, [rows]);

  const dirty =
    edited.length !== rows.length ||
    edited.some((row, index) => {
      const source = rows[index];
      return (
        !source ||
        row.nodeCode !== source.nodeCode ||
        row.enabled !== source.enabled ||
        row.push !== source.push ||
        row.offsets.join(",") !== source.offsets.join(",")
      );
    });

  const update = (nodeCode: string, patch: Partial<EditedRow>): void => {
    setEdited((prev) => prev.map((row) => (row.nodeCode === nodeCode ? { ...row, ...patch } : row)));
  };

  const columns: TableProps<ReminderPolicyRow>["columns"] = [
    {
      title: "节点",
      dataIndex: "label",
      key: "label",
      width: 190,
      render: (_value, row) => (
        <Flex vertical gap={2}>
          <Typography.Text strong>{row.label}</Typography.Text>
          <Tag color={row.kind === "milestone" ? "blue" : "default"}>{row.kind === "milestone" ? "订单交期" : "流程节点"}</Tag>
        </Flex>
      ),
    },
    {
      title: "截止日来源",
      dataIndex: "deadline",
      key: "deadline",
      width: 200,
      render: (value: string) => <Typography.Text type="secondary">{value}</Typography.Text>,
    },
    {
      title: "提醒日（距截止日）",
      key: "offsets",
      render: (_value, row) => {
        const current = edited.find((item) => item.nodeCode === row.nodeCode);
        if (!current) return null;
        const choices = [...new Set([...OFFSET_CHOICES, ...current.offsets])].toSorted((a, b) => b - a);
        return (
          <Select
            mode="multiple"
            style={{ minWidth: 260 }}
            value={current.offsets}
            options={choices.map((day) => ({ value: day, label: offsetLabel(day) }))}
            onChange={(values: number[]) => update(row.nodeCode, { offsets: [...values].toSorted((a, b) => b - a) })}
            placeholder="选择提醒日，如 7/3/1/0"
            maxTagCount="responsive"
            disabled={!current.enabled}
          />
        );
      },
    },
    {
      title: "推送",
      key: "push",
      width: 90,
      render: (_value, row) => {
        const current = edited.find((item) => item.nodeCode === row.nodeCode);
        if (!current) return null;
        return (
          <Switch checked={current.push} disabled={!current.enabled} onChange={(checked) => update(row.nodeCode, { push: checked })} />
        );
      },
    },
    {
      title: "启用",
      key: "enabled",
      width: 80,
      render: (_value, row) => {
        const current = edited.find((item) => item.nodeCode === row.nodeCode);
        if (!current) return null;
        return (
          <Switch
            checked={current.enabled}
            onChange={(checked) => update(row.nodeCode, checked ? { enabled: true } : { enabled: false, push: false })}
          />
        );
      },
    },
    {
      title: "最近更新",
      key: "updatedAt",
      width: 150,
      render: (_value, row) =>
        row.configured && row.updatedAt ? (
          <Typography.Text type="secondary">
            {dayjs(row.updatedAt).format("MM-DD HH:mm")}
            {row.updatedByName ? ` · ${row.updatedByName}` : ""}
          </Typography.Text>
        ) : (
          <Typography.Text type="secondary">默认</Typography.Text>
        ),
    },
  ];

  if (!currentOrg) {
    return <Alert type="warning" showIcon title="暂无可配置的组织" description="请先加入或选择一个组织。" />;
  }

  return (
    <Flex vertical gap="middle">
      <Card
        size="small"
        title={
          <Flex gap="small" align="center" wrap>
            <span>跟单到期提醒</span>
            {isAdmin ? (
              <Select
                size="small"
                style={{ minWidth: 180 }}
                value={currentOrg.id}
                options={orgOptions}
                onChange={onSelectOrg}
                aria-label="选择组织"
              />
            ) : (
              <Tag>{currentOrg.name}</Tag>
            )}
          </Flex>
        }
        extra={
          <Button
            color="primary"
            variant="solid"
            disabled={!dirty}
            loading={busy}
            onClick={() => post({ intent: "save-order-reminders", orgId: currentOrg.id, policies: edited })}
          >
            保存
          </Button>
        }
      >
        <Flex vertical gap="middle">
          <Typography.Text type="secondary">
            提醒日按「距截止日的天数」计算，可多选；例如 7/3/1/0 表示提前 7/3/1
            天与当天各提醒一次。铃铛里的提醒点掉只压当天，第二天仍会按设置出现，直到节点完成或标记不适用。
          </Typography.Text>
          <Table<ReminderPolicyRow>
            rowKey="nodeCode"
            size="small"
            columns={columns}
            dataSource={rows}
            pagination={false}
            scroll={{ y: 520 }}
          />
        </Flex>
      </Card>
      <Alert
        type="info"
        showIcon
        title="推送说明"
        description="开启推送的节点会在提醒日当天写一条站内通知并实时弹出；逾期后最多推送到第 7 天，铃铛里的逾期提醒会保留到 90 天。未开启推送的节点只出现在铃铛里。"
      />
    </Flex>
  );
}
