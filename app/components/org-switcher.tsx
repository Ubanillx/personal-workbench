import type React from "react";
import { useEffect, useRef } from "react";
import { App as AntdApp, Button, Dropdown, Space, Tag } from "antd";
import { SwapOutlined } from "@ant-design/icons";
import { useFetcher, useRevalidator } from "react-router";
import type { MenuProps } from "antd";

/** 顶部「当前组织」切换器：普通用户/管理者在自己的有效成员关系中切换；管理员保持全部组织视图 */
export type OrgOption = { isProduct?: boolean; orgId: string; orgName: string; role: "manager" | "member" | "product" };

type SwitchResponse = { ok: true; data: { activeOrgId: string | null } } | { ok: false; error?: { code?: string; message?: string } };

const ROLE_LABEL: Record<OrgOption["role"], string> = { manager: "组织管理者", member: "普通成员", product: "产品员" };

export function OrgSwitcher({
  memberships,
  activeOrgId,
  isAdmin,
}: {
  memberships: OrgOption[];
  activeOrgId: string | null;
  isAdmin: boolean;
}): React.ReactElement | null {
  const { message } = AntdApp.useApp();
  const fetcher = useFetcher<SwitchResponse>();
  const revalidator = useRevalidator();
  const handled = useRef<unknown>(null);
  const current = memberships.find((item) => item.orgId === activeOrgId) ?? memberships[0] ?? null;
  const switching = fetcher.state !== "idle";

  useEffect(() => {
    if (fetcher.state !== "idle" || !fetcher.data || handled.current === fetcher.data) return;
    handled.current = fetcher.data;
    if (fetcher.data.ok) {
      message.success("已切换当前组织");
      void revalidator.revalidate();
    } else {
      message.error(fetcher.data.error?.message ?? "切换组织失败");
    }
  }, [fetcher.state, fetcher.data, message, revalidator]);

  if (isAdmin) {
    return (
      <span className="org-switcher" aria-label="当前组织">
        <Tag color="blue">全部组织</Tag>
      </span>
    );
  }
  if (!current) return null;

  if (memberships.length <= 1) {
    return (
      <span className="org-switcher" aria-label="当前组织">
        <Tag>{current.orgName}</Tag>
      </span>
    );
  }

  const items: MenuProps["items"] = memberships.map((item) => ({
    key: item.orgId,
    label: (
      <Space size={6}>
        <span>{item.orgName}</span>
        <Tag variant="filled" color={item.role === "manager" ? "green" : "default"}>
          {item.role === "manager" && item.isProduct ? "组织管理者兼产品员" : ROLE_LABEL[item.role]}
        </Tag>
      </Space>
    ),
  }));

  const switchTo = (orgId: string): void => {
    if (orgId === current.orgId || switching) return;
    fetcher.submit({ orgId }, { method: "post", encType: "application/json", action: "/api/session/org" });
  };

  return (
    <span className="org-switcher" aria-label="当前组织">
      <Dropdown
        trigger={["click"]}
        menu={{
          items,
          selectable: true,
          selectedKeys: [current.orgId],
          onClick: ({ key }) => switchTo(key),
        }}
      >
        <Button color="default" variant="text" size="small" icon={<SwapOutlined />} loading={switching} aria-label="切换当前组织">
          <span className="org-switcher-label">{current.orgName}</span>
        </Button>
      </Dropdown>
    </span>
  );
}
