import type React from "react";
import { Outlet, useLoaderData } from "react-router";
import { requireUserOrRedirect } from "../lib/ui.server";
import { getOrder } from "../lib/order-tracking/store.server";
import { isLeadershipUser } from "../lib/order-tracking/access.server";
import { orderSampleProgress, sampleLinkCandidates } from "../lib/sample-tracking/store.server";

/** 同一条 /orders URL 的独立详情数据，SSR、直达链接和写后重新校验共用。 */
export function loader({ request }: { request: Request }) {
  const user = requireUserOrRedirect(request);
  const detailId = new URL(request.url).searchParams.get("order");
  const detail = detailId ? getOrder(user, detailId) : null;
  const sampleProgress = detail ? orderSampleProgress({ id: detail.order.id }) : [];
  const canLinkSample = detail
    ? !isLeadershipUser(user) &&
      (user.role === "admin" ||
        detail.order.createdBy === user.id ||
        (user.role === "manager" && Boolean(user.orgId) && user.orgId === detail.order.orgId))
    : false;
  const canDeleteOrder = canLinkSample;
  const linkableSamples = canLinkSample ? sampleLinkCandidates() : [];
  return { detail, sampleProgress, linkableSamples, canLinkSample, canDeleteOrder };
}

export type OrderDetailData = ReturnType<typeof loader>;

export default function OrderDetailLayout(): React.ReactElement {
  const data = useLoaderData<typeof loader>();
  return <Outlet context={data} />;
}
