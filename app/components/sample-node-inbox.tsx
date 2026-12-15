import type React from "react";
import { useEffect, useRef } from "react";
import { useFetcher, useRevalidator } from "react-router";
import { App as AntdApp, Button, Card, Flex, Progress, Table, Tag, Typography } from "antd";
import type { TableColumnsType } from "antd";
import { CheckOutlined, StopOutlined } from "@ant-design/icons";
import type { ActionableSampleNode } from "../lib/sample-tracking/store.server";
import { dataTable } from "./table-layout";

/**
 * 「任务进展」里的样品跟进待办：只列产品部当前账号能维护的未完成节点。
 * 完成/不适用直接调用 `/samples` 的 action，与样品详情里的勾选等价。
 */
export function SampleNodeInbox({ nodes }: { nodes: ActionableSampleNode[] }): React.ReactElement | null {
  const fetcher = useFetcher<{ ok?: boolean; error?: { message?: string } }>();
  const revalidator = useRevalidator();
  const { message } = AntdApp.useApp();
  const handledAction = useRef<typeof fetcher.data | null>(null);

  useEffect(() => {
    if (fetcher.state !== "idle" || !fetcher.data || handledAction.current === fetcher.data) return;
    handledAction.current = fetcher.data;
    if (fetcher.data.ok) {
      void message.success("已更新，样品进度已同步");
      revalidator.revalidate();
    } else {
      void message.error(fetcher.data.error?.message ?? "操作失败");
    }
  }, [fetcher.state, fetcher.data, message, revalidator]);

  const busy = fetcher.state !== "idle";

  const act = (node: ActionableSampleNode, action: "complete" | "skip"): void => {
    fetcher.submit(
      { intent: "node", sampleId: node.sampleId, code: node.nodeCode, action },
      { method: "post", action: "/samples", encType: "application/json" },
    );
  };

  const columns: TableColumnsType<ActionableSampleNode> = [
    {
      title: "货号",
      key: "itemNo",
      width: 160,
      render: (_value, node) => <Typography.Link href={`/samples?sample=${node.sampleId}`}>{node.itemNo}</Typography.Link>,
    },
    {
      title: "样品",
      key: "sample",
      width: 220,
      render: (_value, node) => (
        <Typography.Text type="secondary">{[node.designer || "未填设计师", node.factory || "—"].join(" · ")}</Typography.Text>
      ),
    },
    { title: "节点", dataIndex: "nodeName", key: "nodeName", width: 150 },
    { title: "样品进度", key: "progress", width: 150, render: (_value, node) => <Progress percent={node.progressPercent} size="small" /> },
    {
      title: "计划日",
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
        node.overdueDays ? <Tag color="error">逾期 {node.overdueDays} 天</Tag> : <Tag color="processing">待跟进</Tag>,
    },
    {
      title: "操作",
      key: "actions",
      width: 170,
      ellipsis: false,
      render: (_value, node) =>
        !node.canEdit || node.nodeCode === "hd_photos" ? (
          <Typography.Link href={`/samples?sample=${node.sampleId}`}>{node.canEdit ? "填写高清图链接" : "查看进度"}</Typography.Link>
        ) : (
          <Flex gap={4}>
            <Button size="small" icon={<CheckOutlined />} disabled={busy} onClick={() => act(node, "complete")}>
              完成
            </Button>
            <Button size="small" type="text" icon={<StopOutlined />} disabled={busy} onClick={() => act(node, "skip")}>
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
          <span>样品跟进待办</span>
          <Tag>{nodes.length} 个未完成</Tag>
          {overdue ? <Tag color="error">逾期 {overdue}</Tag> : null}
        </Flex>
      }
      extra={<Typography.Link href="/samples">去样品跟进</Typography.Link>}
    >
      <Table<ActionableSampleNode>
        {...dataTable({ columns })}
        rowKey={(node) => `${node.sampleId}:${node.nodeCode}`}
        size="small"
        dataSource={nodes}
        pagination={false}
        locale={{ emptyText: "暂无可见的样品跟进待办" }}
      />
      <Typography.Text type="secondary">
        显示可见样品的未完成节点（按计划日取前 20 条）；跟单可查看关联样品，产品部可更新节点。高清图需到详情填写路径或链接。
      </Typography.Text>
    </Card>
  );
}
