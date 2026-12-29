import { Button, Card, Flex, Segmented, Table, Tag, Typography } from "antd";
import type { productMembers } from "../../lib/product-role.server";
import { dataTable } from "../table-layout";
import { useListParams } from "../crud-hooks";

export type AssistantMember = ReturnType<typeof productMembers>[number];

export function AssistantOverview({
  members,
  onEdit,
  busy,
}: {
  members: AssistantMember[];
  onEdit: (member: AssistantMember) => void;
  busy: boolean;
}) {
  const list = useListParams();
  const view = list.get("relations", "products");
  const reverse = view === "assistants" || view === "shared";
  const byId = new Map(members.map((m) => [m.id, m]));
  const principals = new Map<string, AssistantMember[]>();
  const products = members.filter((m) => m.isProduct || (m.role === "manager" && m.assistantIds.length));
  for (const person of products) {
    for (const id of person.assistantIds) {
      const linked = principals.get(id) ?? [];
      linked.push(person);
      principals.set(id, linked);
    }
  }
  const assistants = members.filter((m) => principals.has(m.id));
  const shared = assistants.filter((m) => (principals.get(m.id)?.length ?? 0) > 1);
  const empty = products.filter((m) => !m.assistantIds.length);
  const data = view === "shared" ? shared : view === "empty" ? empty : reverse ? assistants : products;
  const taskLink = (person: AssistantMember, label = person.name) => (
    <a href={"/tasks?" + new URLSearchParams({ org: person.orgId, assignee: person.id })} title={person.username}>
      {label}
    </a>
  );
  const layout = dataTable<AssistantMember>({
    columns: [
      {
        title: reverse ? "助理" : "产品员 / 经理",
        key: "person",
        width: 180,
        render: (_, person) => (
          <Flex wrap gap="small">
            {taskLink(person)}
            {person.role === "manager" && <Tag color="blue">{person.isProduct ? "经理兼产品员" : "经理"}</Tag>}
          </Flex>
        ),
      },
      {
        title: reverse ? "服务的产品员 / 经理" : "对应助理",
        key: "related",
        ellipsis: false,
        render: (_, person) => {
          const related = reverse ? principals.get(person.id) : person.assistantIds.map((id) => byId.get(id));
          if (!related?.length) return <Typography.Text type="secondary">暂无助理</Typography.Text>;
          return (
            <Flex gap="small" wrap>
              {related.map(
                (m) =>
                  m && (
                    <span key={m.id}>
                      {taskLink(m)}{" "}
                      {!reverse && (principals.get(m.id)?.length ?? 0) > 1 && <Tag color="cyan">{principals.get(m.id)?.length} 人共用</Tag>}
                    </span>
                  ),
              )}
            </Flex>
          );
        },
      },
      { title: "已完成 / 总数", key: "count", width: 140, render: (_, m) => m.stats.completed + " / " + m.stats.total },
      { title: "待验收", key: "pending", width: 95, render: (_, m) => m.stats.pending },
      {
        title: "操作",
        key: "actions",
        width: 120,
        ellipsis: false,
        render: (_, person) =>
          reverse ? (
            taskLink(person, "查看任务")
          ) : (
            <Button type="link" disabled={busy} onClick={() => onEdit(person)}>
              调整助理
            </Button>
          ),
      },
    ],
  });
  return (
    <Card title="助理关系" variant="outlined">
      <Flex vertical gap="middle">
        <Flex wrap align="center" gap="small">
          <Segmented
            style={{ maxWidth: "100%", overflowX: "auto" }}
            value={view}
            onChange={(value) => list.patch({ relations: String(value) })}
            options={[
              { value: "products", label: "产品员及经理 " + products.length },
              { value: "assistants", label: "助理 " + assistants.length },
              { value: "empty", label: "暂无助理 " + empty.length },
              { value: "shared", label: "多人共用 " + shared.length },
            ]}
          />
          <Typography.Text type="secondary">按首列人员负责的可见任务统计，点击姓名查看进度</Typography.Text>
        </Flex>
        <Table<AssistantMember>
          {...layout}
          rowKey="id"
          size="small"
          dataSource={data}
          pagination={{ pageSize: 8, hideOnSinglePage: true, showSizeChanger: false }}
        />
      </Flex>
    </Card>
  );
}
