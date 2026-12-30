import { useState } from "react";
import { Button, Card, Dropdown, Flex, Progress, Typography } from "antd";
import { HolderOutlined, MoreOutlined } from "@ant-design/icons";
import type { samplesPage } from "../lib/sample-tracking/store.server";
import { dimensionTones } from "../lib/dimension-tones";
import { SampleImageThumb } from "./sample-image";

type Summary = ReturnType<typeof samplesPage>["rows"][number];
type BoardProps = {
  samples: Summary[];
  groups: { id: string; name: string }[];
  filter: string | undefined;
  busy: boolean;
  open: (sampleId: string) => void;
  move: (sampleId: string, dimensionId: string) => void;
};

export function SampleBoard({ samples, groups, filter, busy, open, move }: BoardProps) {
  const [dragging, setDragging] = useState<Summary | null>(null);
  const [target, setTarget] = useState("");
  const [limits, setLimits] = useState<Record<string, number>>({});
  const byGroup = new Map<string, Summary[]>(groups.map((group) => [group.id, []]));
  for (const sample of samples) byGroup.get(sample.dimensionId)?.push(sample);
  const tones = dimensionTones(groups.filter((group) => group.id !== "unclassified").map((group) => group.id));
  const visible = groups.filter((group) => !filter || group.id === filter);
  const draggable = !busy && visible.length > 1;
  function resetDrag() {
    setDragging(null);
    setTarget("");
  }
  return (
    <div className="task-board" style={visible.length === 1 ? { gridTemplateColumns: "minmax(0, 1fr)" } : {}}>
      {visible.map((group) => {
        const items = byGroup.get(group.id)!;
        const limit = limits[group.id] ?? 20;
        const destinations = groups.filter((other) => other.id !== group.id).map((other) => ({ key: other.id, label: other.name }));
        const canDrop = draggable && dragging && dragging.dimensionId !== group.id;
        return (
          <Card
            key={group.id}
            className={`task-board-card${target === group.id ? " is-drop-target" : ""}`}
            styles={{ body: { padding: 0 } }}
            onDragOver={(event) => {
              if (!canDrop) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = "move";
              setTarget(group.id);
            }}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setTarget("");
            }}
            onDrop={(event) => {
              event.preventDefault();
              if (canDrop) move(dragging.id, group.id);
              resetDrag();
            }}
          >
            <div className="task-board-head">
              <span className="task-board-dimension" style={{ ...tones[group.id], overflowWrap: "anywhere" }}>
                {group.name}
              </span>
              <span className="task-board-count">{items.length}</span>
            </div>
            <div className="task-board-body" style={{ maxHeight: "62vh", overflowY: "auto" }}>
              {!items.length && (
                <Typography.Text type="secondary" className="task-board-empty">
                  {draggable && samples.length ? "拖动样品到这里" : "暂无样品"}
                </Typography.Text>
              )}
              {items.slice(0, limit).map((sample) => (
                <div
                  key={sample.id}
                  className={`task-board-item${dragging?.id === sample.id ? " is-dragging" : ""}`}
                  draggable={draggable}
                  onDragStart={(event) => {
                    event.dataTransfer.effectAllowed = "move";
                    event.dataTransfer.setData("text/plain", sample.itemNo);
                    setDragging(sample);
                  }}
                  onDragEnd={resetDrag}
                >
                  <Flex align="center" gap="small">
                    {draggable && <HolderOutlined style={{ color: "var(--ant-color-text-tertiary)" }} />}
                    <SampleImageThumb value={sample.imageUrl} alt={sample.itemNo} />
                    <Flex vertical flex={1} style={{ minWidth: 0 }}>
                      <Button type="link" className="task-board-title" onClick={() => open(sample.id)}>
                        {sample.itemNo}
                      </Button>
                      <Typography.Text type="secondary" className="task-board-meta" style={{ overflowWrap: "anywhere" }}>
                        {[sample.trackerName, sample.factory, sample.requiredSampleDate && `要求到样 ${sample.requiredSampleDate}`]
                          .filter(Boolean)
                          .join(" · ")}
                      </Typography.Text>
                      <Flex gap="small" align="center">
                        <Progress
                          size="small"
                          showInfo={false}
                          percent={sample.applicable ? Math.round((sample.doneNodeCount * 100) / sample.applicable) : 100}
                        />
                        <span className="task-board-meta">
                          {sample.doneNodeCount}/{sample.applicable}
                        </span>
                      </Flex>
                    </Flex>
                    {destinations.length > 0 && (
                      <Dropdown
                        disabled={busy}
                        trigger={["click"]}
                        menu={{ items: destinations, onClick: ({ key }) => move(sample.id, key) }}
                      >
                        <Button size="small" type="text" icon={<MoreOutlined />} aria-label={`移动 ${sample.itemNo} 到其他维度`} />
                      </Dropdown>
                    )}
                  </Flex>
                </div>
              ))}
              {items.length > limit && (
                <Button type="link" onClick={() => setLimits((current) => ({ ...current, [group.id]: limit + 20 }))}>
                  加载更多（剩余 {items.length - limit} 个）
                </Button>
              )}
            </div>
          </Card>
        );
      })}
    </div>
  );
}
