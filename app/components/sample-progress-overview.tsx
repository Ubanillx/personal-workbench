import { Flex, Progress, Tag, Typography } from "antd";
import type { TableColumnsType } from "antd";
import type { samplesPage } from "../lib/sample-tracking/store.server";
import { SampleImageThumb } from "./sample-image";
import { TrackingOverview } from "./tracking-overview";

type SamplePage = ReturnType<typeof samplesPage>;
type SampleSummary = SamplePage["rows"][number];

/** 任务进展内的样品全貌，含已完成样品；复用样品服务的权限与分页。 */
export function SampleProgressOverview({ page }: { page: SamplePage }) {
  const columns: TableColumnsType<SampleSummary> = [
    {
      title: "货号",
      key: "itemNo",
      width: 240,
      render: (_value, sample) => (
        <Flex align="center" gap={10}>
          <SampleImageThumb value={sample.imageUrl} alt={sample.itemNo} />
          <Flex vertical align="start" gap={4}>
            <Typography.Link href={`/samples?sample=${sample.id}`}>{sample.itemNo}</Typography.Link>
            <Tag color={sample.linkedOrderCount ? "blue" : "default"}>
              {sample.linkedOrderCount ? `${sample.linkedOrderCount} 单` : "未关联"}
            </Tag>
          </Flex>
        </Flex>
      ),
    },
    { title: "样品类型", key: "sampleType", dataIndex: "sampleType", width: 140 },
    { title: "设计师", key: "designer", dataIndex: "designer", width: 100 },
    { title: "工厂", key: "factory", dataIndex: "factory", width: 150 },
    {
      title: "跟进人",
      key: "trackerName",
      dataIndex: "trackerName",
      width: 100,
      render: (value: string) => value || "—",
    },
    { title: "颜色", key: "color", dataIndex: "color", width: 100 },
    {
      title: "打样 / 到样",
      key: "dates",
      width: 170,
      render: (_value, sample) => (
        <Flex vertical>
          <Typography.Text type="secondary">安排 {sample.plannedSampleDate || "—"}</Typography.Text>
          <Typography.Text type="secondary">要求 {sample.requiredSampleDate || "—"}</Typography.Text>
        </Flex>
      ),
    },
    {
      title: "跟进进度",
      key: "progress",
      width: 180,
      render: (_value, sample) => (
        <Flex vertical>
          <Progress percent={sample.applicable ? Math.round((sample.doneNodeCount * 100) / sample.applicable) : 100} size="small" />
          <Typography.Text type="secondary">
            已完成 {sample.doneNodeCount}/{sample.applicable}
          </Typography.Text>
        </Flex>
      ),
    },
    {
      title: "操作",
      key: "actions",
      width: 80,
      ellipsis: false,
      render: (_value, sample) => <Typography.Link href={`/samples?sample=${sample.id}`}>详情</Typography.Link>,
    },
  ];
  return (
    <TrackingOverview
      prefix="sampleOverview"
      title="样品跟进"
      destination="/samples"
      placeholder="搜索样品货号、设计师或工厂"
      emptyText="暂无符合条件的样品"
      page={page}
      columns={columns}
    />
  );
}
