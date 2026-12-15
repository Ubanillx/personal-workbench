import { useState } from "react";
import { Button, Card, Checkbox, Flex, Select, Space, Tag, Typography } from "antd";
import dayjs from "dayjs";
import type { OrderSampleProgress, SampleLinkCandidate } from "../lib/sample-tracking/store.server";
import { SampleResourceLink } from "./sample-resource-link";

export function OrderSamplesCard({
  samples,
  candidates,
  canLink,
  busy,
  onLink,
}: {
  samples: OrderSampleProgress[];
  candidates: SampleLinkCandidate[];
  canLink: boolean;
  busy: boolean;
  onLink: (ids: string[]) => void;
}) {
  const [selectedId, setSelectedId] = useState<string>();
  const [toLink, setToLink] = useState<string[]>([]);
  const selected = samples.find((sample) => sample.sampleId === selectedId) ?? samples[0];
  const available = candidates.filter((candidate) => !samples.some((sample) => sample.sampleId === candidate.id));
  return (
    <Card size="small" title="产品部样品进度">
      <Flex vertical gap="middle">
        <Typography.Text type="secondary">按货号和工厂自动关联；一张跟单可关联多个样品，选择一个样品查看进度。</Typography.Text>
        {canLink ? (
          <Flex gap="small" wrap>
            <Select
              aria-label="关联产品部样品"
              mode="multiple"
              showSearch={{ optionFilterProp: "label" }}
              placeholder="搜索货号或工厂，可多选"
              style={{ flex: 1, minWidth: 240 }}
              value={toLink}
              disabled={busy}
              options={available.map((item) => ({
                value: item.id,
                label: `${item.itemNo} · ${item.factory || "未填工厂"} · ${item.orgName}`,
              }))}
              onChange={setToLink}
            />
            <Button
              type="primary"
              loading={busy}
              disabled={!toLink.length}
              onClick={() => {
                onLink(toLink);
                setToLink([]);
              }}
            >
              关联所选样品
            </Button>
          </Flex>
        ) : null}
        {selected ? (
          <>
            <Select
              aria-label="查看样品进度"
              showSearch={{ optionFilterProp: "label" }}
              style={{ width: "100%" }}
              value={selected.sampleId}
              options={samples.map((sample) => ({
                value: sample.sampleId,
                label: `${sample.itemNo} · ${sample.factory || "未填工厂"} · ${sample.sampleOrgName} · 已完成 ${sample.doneCount}/${sample.nodes.filter((node) => node.status !== "skipped").length}`,
              }))}
              onChange={setSelectedId}
            />
            <Space wrap>
              <Typography.Text strong>货号 {selected.itemNo}</Typography.Text>
              <Tag>{selected.factory || "未填工厂"}</Tag>
              <Tag>{selected.sampleOrgName}</Tag>
              <Typography.Link href={`/samples?sample=${selected.sampleId}`}>查看样品</Typography.Link>
            </Space>
            {selected.nodes.map((node) => (
              <Flex key={node.code} align="center" justify="space-between" gap="small" wrap>
                <Checkbox checked={node.status === "done"} disabled>
                  <Typography.Text>{node.name}</Typography.Text>
                </Checkbox>
                <Space wrap>
                  {node.code === "hd_photos" && node.remark ? <SampleResourceLink value={node.remark} /> : null}
                  <Typography.Text type="secondary">
                    {node.code === "line_inspection"
                      ? node.remark
                      : node.status === "done"
                        ? `${node.completedByName || "产品部"} · ${node.completedAt ? dayjs(node.completedAt).format("YYYY-MM-DD HH:mm") : ""}`
                        : node.status === "skipped"
                          ? "不适用"
                          : "待产品部完成"}
                  </Typography.Text>
                  <Tag color={node.status === "done" ? "green" : "default"}>
                    {node.status === "done" ? "已完成" : node.status === "skipped" ? "不适用" : "待跟进"}
                  </Tag>
                </Space>
              </Flex>
            ))}
            <Typography.Text type="secondary">已关联 {samples.length} 个样品。产品部更新后自动同步到这里。</Typography.Text>
          </>
        ) : (
          <Typography.Text type="secondary">暂无关联样品；可按货号和工厂搜索并多选关联。</Typography.Text>
        )}
      </Flex>
    </Card>
  );
}
