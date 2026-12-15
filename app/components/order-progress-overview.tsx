import { Flex, Progress, Tag, Typography, type TableColumnsType } from "antd";
import type { orderProgressPage } from "../lib/order-tracking/store.server";
import { TrackingOverview } from "./tracking-overview";

type OrderPage = ReturnType<typeof orderProgressPage>;
type OrderSummary = OrderPage["rows"][number];

const columns: TableColumnsType<OrderSummary> = [
  {
    title: "合同号 / PO号",
    key: "contract",
    width: 190,
    render: (_value, order) => (
      <Flex vertical>
        <Typography.Link href={`/orders?order=${order.id}`}>{order.contract}</Typography.Link>
        <Typography.Text type="secondary">{order.poNo || "—"}</Typography.Text>
      </Flex>
    ),
  },
  {
    title: "客户 / 工厂",
    key: "customer",
    width: 150,
    render: (_value, order) => (
      <Flex vertical>
        <Typography.Text>{order.customerName || "—"}</Typography.Text>
        <Typography.Text type="secondary">{order.factory || "—"}</Typography.Text>
      </Flex>
    ),
  },
  { title: "货号", dataIndex: "itemNo", width: 140, render: (value: string) => value || "—" },
  { title: "跟单员", dataIndex: "trackerName", width: 100 },
  {
    title: "交期 / ETD",
    key: "dates",
    width: 150,
    render: (_value, order) => (
      <Flex vertical>
        <Typography.Text>工厂 {order.factoryDue || "—"}</Typography.Text>
        <Typography.Text type="secondary">客户 {order.customerEtd || "—"}</Typography.Text>
      </Flex>
    ),
  },
  {
    title: "下一待办 / 负责人",
    key: "next",
    width: 205,
    ellipsis: false,
    render: (_value, order) =>
      order.next ? (
        <Flex vertical>
          <Typography.Text>{order.next.name}</Typography.Text>
          <Typography.Text type="secondary">
            {order.next.assignee || "未指派"} · {order.next.dueDate || "未设截止日"}
          </Typography.Text>
        </Flex>
      ) : order.blocked ? (
        <Tag>待前置</Tag>
      ) : (
        <Tag color="success">无待办</Tag>
      ),
  },
  {
    title: "跟单进度",
    key: "progress",
    width: 180,
    ellipsis: false,
    render: (_value, order) => (
      <Flex vertical gap={2}>
        <Progress percent={order.progressPercent} size="small" />
        <Flex wrap gap={4}>
          <Typography.Text type="secondary">
            已完成 {order.done}/{order.applicable}
          </Typography.Text>
          {order.overdue > 0 && <Tag color="error">逾期 {order.overdue}</Tag>}
          {order.blocked > 0 && <Tag>待前置 {order.blocked}</Tag>}
        </Flex>
      </Flex>
    ),
  },
  {
    title: "操作",
    key: "actions",
    width: 68,
    ellipsis: false,
    render: (_value, order) => <Typography.Link href={`/orders?order=${order.id}`}>详情</Typography.Link>,
  },
];

export function OrderProgressOverview({ page }: { page: OrderPage }) {
  return (
    <TrackingOverview
      prefix="orderOverview"
      title="跟单推进"
      destination="/orders"
      placeholder="搜索合同号、PO号、客户或货号"
      emptyText="暂无符合条件的订单"
      page={page}
      columns={columns}
    />
  );
}
