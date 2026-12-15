import { Card, Flex, Input, Table, Typography, type TableColumnsType } from "antd";
import { useSearchParams } from "react-router";
import type { Paged } from "../lib/paging";
import { dataTable, paginationBase } from "./table-layout";

type OverviewProps<Row> = {
  prefix: "sampleOverview" | "orderOverview";
  title: string;
  destination: string;
  placeholder: string;
  emptyText: string;
  page: Paged<Row>;
  columns: TableColumnsType<Row>;
};

export function TrackingOverview<Row extends { id: string }>({
  prefix,
  title,
  destination,
  placeholder,
  emptyText,
  page,
  columns,
}: OverviewProps<Row>) {
  const [params, setParams] = useSearchParams();
  const query = params.get(`${prefix}Q`) ?? "";
  const update = (current: number, size: number, keyword = query) => {
    setParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        if (keyword) next.set(`${prefix}Q`, keyword);
        else next.delete(`${prefix}Q`);
        next.set(`${prefix}Page`, String(current));
        next.set(`${prefix}Size`, String(size));
        return next;
      },
      { preventScrollReset: true },
    );
  };
  return (
    <Card size="small" title={`${title}情况`} extra={<Typography.Link href={destination}>去{title}</Typography.Link>}>
      <Flex vertical gap="middle">
        <Input.Search
          key={query}
          defaultValue={query}
          allowClear
          placeholder={placeholder}
          onSearch={(value) => update(1, page.size, value.trim())}
          style={{ maxWidth: 360 }}
        />
        <Table<Row>
          {...dataTable({ columns })}
          rowKey="id"
          size="small"
          dataSource={page.rows}
          pagination={{
            ...paginationBase,
            current: page.page,
            pageSize: page.size,
            total: page.total,
            onChange: (current, size) => update(size === page.size ? current : 1, size),
          }}
          locale={{ emptyText }}
        />
      </Flex>
    </Card>
  );
}
