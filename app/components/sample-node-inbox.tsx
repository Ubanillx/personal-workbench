import type React from "react";
import { useEffect, useRef } from "react";
import { useFetcher, useRevalidator } from "react-router";
import { App as AntdApp, Button, Card, Flex, Table, Tag, Typography } from "antd";
import type { TableColumnsType } from "antd";
import { CheckOutlined, StopOutlined } from "@ant-design/icons";
import type { ActionableSampleNode } from "../lib/sample-tracking/store.server";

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

  if (!nodes.length) return null;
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
      render: (_value, node) => (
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
        rowKey={(node) => `${node.sampleId}:${node.nodeCode}`}
        size="small"
        columns={columns}
        dataSource={nodes}
        pagination={false}
        scroll={{ x: 920 }}
      />
      <Typography.Text type="secondary">
        这里只显示产品部可维护的未完成节点（最多 20
        条）；「是否需要线验」由首单自动决定，「高清图」需到样品详情填写路径/链接，都不在待办里出现。
      </Typography.Text>
    </Card>
  );
}
