import type React from "react";
import { useEffect, useRef } from "react";
import { useFetcher, useRevalidator } from "react-router";
import { App as AntdApp, Button, Card, Flex, Progress, Table, Tag, Tooltip, Typography } from "antd";
import type { TableColumnsType } from "antd";
import { CheckOutlined, StopOutlined } from "@ant-design/icons";
import type { ActionableOrderNode } from "../lib/order-tracking/store.server";
import { dataTable } from "./table-layout";

/**
 * 「任务进展」里的跟单节点待办：只列未完成 / 进行中的销售节点。
 * 完成操作直接调用 `/orders` 的 action，写的是同一张 `order_nodes`，
 * 所以跟单推进的汇总与看板会立即同步，不存在第二份进度。
 */
export function OrderNodeInbox({ nodes }: { nodes: ActionableOrderNode[] }): React.ReactElement | null {
  const fetcher = useFetcher<{ ok?: boolean; error?: { message?: string } }>();
  const revalidator = useRevalidator();
  const { message } = AntdApp.useApp();
  const handledAction = useRef<typeof fetcher.data | null>(null);

  useEffect(() => {
    if (fetcher.state !== "idle" || !fetcher.data || handledAction.current === fetcher.data) return;
    handledAction.current = fetcher.data;
    if (fetcher.data.ok) {
      void message.success("已更新，跟单推进的进度已同步");
      revalidator.revalidate();
    } else {
      void message.error(fetcher.data.error?.message ?? "操作失败");
    }
  }, [fetcher.state, fetcher.data, message, revalidator]);

  const busy = fetcher.state !== "idle";

  const act = (node: ActionableOrderNode, action: "complete" | "skip"): void => {
    fetcher.submit(
      { intent: "node", orderId: node.orderId, code: node.nodeCode, action },
      { method: "post", action: "/orders", encType: "application/json" },
    );
  };

  const columns: TableColumnsType<ActionableOrderNode> = [
    {
      title: "订单",
      key: "order",
      width: 220,
      render: (_value, node) => (
        <Typography.Link href={`/orders?order=${node.orderId}`}>
          {node.contract}
          {node.factory ? ` · ${node.factory}` : ""}
        </Typography.Link>
      ),
    },
    { title: "节点", dataIndex: "nodeName", key: "nodeName", width: 150 },
    { title: "跟单进度", key: "progress", width: 150, render: (_value, node) => <Progress percent={node.progressPercent} size="small" /> },
    { title: "负责人", dataIndex: "assigneeName", key: "assigneeName", width: 110, render: (value: string) => value || "未指派" },
    {
      title: "截止",
      dataIndex: "dueDate",
      key: "dueDate",
      width: 110,
      render: (value: string | null, node) =>
        value ? <Typography.Text {...(node.overdueDays ? { type: "danger" as const } : {})}>{value}</Typography.Text> : "—",
    },
    {
      title: "状态",
      key: "state",
      width: 110,
      render: (_value, node) =>
        node.blocked ? (
          <Tooltip title="前置节点未完成，完成后才可派单">
            <Tag>待前置</Tag>
          </Tooltip>
        ) : node.overdueDays ? (
          <Tag color="error">逾期 {node.overdueDays} 天</Tag>
        ) : (
          <Tag color="processing">待办</Tag>
        ),
    },
    {
      title: "操作",
      key: "actions",
      width: 170,
      ellipsis: false,
      render: (_value, node) => (
        <Flex gap={4}>
          <Button
            size="small"
            icon={<CheckOutlined />}
            disabled={busy || node.blocked || !node.canEdit}
            onClick={() => act(node, "complete")}
          >
            完成
          </Button>
          <Button size="small" type="text" icon={<StopOutlined />} disabled={busy || !node.canEdit} onClick={() => act(node, "skip")}>
            不适用
          </Button>
        </Flex>
      ),
    },
  ];

  const overdue = nodes.filter((node) => node.overdueDays > 0).length;

  return (
    <Card
      size="small"
      title={
        <Flex gap="small" align="center">
          <span>跟单节点待办</span>
          <Tag>{nodes.length} 个未完成</Tag>
          {overdue ? <Tag color="error">逾期 {overdue}</Tag> : null}
        </Flex>
      }
      extra={<Typography.Link href="/orders">去跟单推进</Typography.Link>}
    >
      <Table<ActionableOrderNode>
        {...dataTable({ columns })}
        rowKey="nodeId"
        size="small"
        dataSource={nodes}
        pagination={false}
        locale={{ emptyText: "暂无可见的跟单节点待办" }}
      />
      <Typography.Text type="secondary">
        这里只显示未完成节点（最多 20 条）；完成或标记不适用后自动移除，并回写跟单推进的汇总进度；截止日已过的节点标红。
      </Typography.Text>
    </Card>
  );
}
