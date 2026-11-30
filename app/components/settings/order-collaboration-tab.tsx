import type React from "react";
import { useEffect, useState } from "react";
import { Alert, Button, Card, Flex, Switch, Typography } from "antd";
import dayjs from "dayjs";
import type { OrderCollaborationSettingsView } from "../../lib/order-tracking/settings.server";

/**
 * 全局管理员开关（仅 admin）：
 * - 协作审核：开启时后导入者需第一个导入人批准；关闭时自动并入。
 * - 协作接收人模式：开启时跨部门指派只能选对方接收人名单；关闭时可选对方任意成员。
 */
export function OrderCollaborationTab({
  settings,
  post,
  busy,
}: {
  settings: OrderCollaborationSettingsView;
  post: (payload: Record<string, unknown>) => void;
  busy: boolean;
}): React.ReactElement {
  const [requireReview, setRequireReview] = useState(settings.requireReview);
  const [receiverMode, setReceiverMode] = useState(settings.receiverMode);

  useEffect(() => {
    setRequireReview(settings.requireReview);
    setReceiverMode(settings.receiverMode);
  }, [settings.requireReview, settings.receiverMode]);

  const dirty = requireReview !== settings.requireReview || receiverMode !== settings.receiverMode;

  return (
    <Flex vertical gap="middle">
      <Card size="small" title="跟单协作">
        <Flex vertical gap="large">
          <Flex justify="space-between" align="start" gap="large">
            <Flex vertical gap={4}>
              <Typography.Text strong>协作审核</Typography.Text>
              <Typography.Text type="secondary">
                开启后，后导入同一合同的人（同组织或其他部门）都要等订单第一个导入人批准；关闭后自动并入，并获得该订单的协作权限。
              </Typography.Text>
            </Flex>
            <Switch checked={requireReview} onChange={setRequireReview} />
          </Flex>

          <Flex justify="space-between" align="start" gap="large">
            <Flex vertical gap={4}>
              <Typography.Text strong>协作接收人模式</Typography.Text>
              <Typography.Text type="secondary">
                开启后，跨部门指派只能选对方「协作接收人名单」里的成员；关闭后，可直接指派对方任意启用成员，名单不再限制。
              </Typography.Text>
            </Flex>
            <Switch checked={receiverMode} onChange={setReceiverMode} />
          </Flex>

          <Flex justify="space-between" align="center" gap="small" wrap>
            <Typography.Text type="secondary">
              {settings.updatedAt
                ? `最近更新：${dayjs(settings.updatedAt).format("YYYY-MM-DD HH:mm")}${settings.updatedByName ? ` · ${settings.updatedByName}` : ""}`
                : "尚未修改"}
            </Typography.Text>
            <Button
              color="primary"
              variant="solid"
              disabled={!dirty}
              loading={busy}
              onClick={() => post({ intent: "save-order-collaboration", requireReview, receiverMode })}
            >
              保存
            </Button>
          </Flex>
        </Flex>
      </Card>

      {!requireReview ? (
        <Alert
          type="warning"
          showIcon
          title="协作审核已关闭"
          description="其他人导入同一合同（含其他部门）会直接并入协作，不再产生待审批记录；已有待审批申请在关闭时会一并自动批准。"
        />
      ) : null}

      {!receiverMode ? (
        <Alert
          type="warning"
          showIcon
          title="协作接收人模式已关闭"
          description="跨部门改派不再检查接收人名单，「协作接收人」入口在跟单推进页隐藏；已批准的协作成员不受影响。"
        />
      ) : null}
    </Flex>
  );
}
