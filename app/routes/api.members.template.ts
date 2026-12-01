import ExcelJS from "exceljs";
import { appConfig } from "../lib/context.server";
import { db, rows } from "../lib/db.server";
import { requireAdmin } from "../lib/session.server";

/**
 * GET /api/members/template —— 下载成员批量导入模板（仅管理员）。
 * 第一个工作表是列名与示例；第二个工作表列出本系统现有组织名，方便对照填写「部门」列。
 */
export async function loader({ request }: { request: Request }): Promise<Response> {
  const auth = requireAdmin(request, appConfig().sessionCookieName);
  if (!auth.ok) return auth.response;

  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("成员名单");
  sheet.addRow(["姓名", "邮箱", "部门", "角色", "职位"]);
  sheet.addRow(["示例成员", "example.user@example.com", "户外销售一部", "成员", "销售助理"]);
  sheet.addRow(["示例经理", "example.manager@example.com", "户外销售二部", "管理者", "销售经理"]);
  sheet.getRow(1).font = { bold: true };
  sheet.columns = [{ width: 14 }, { width: 30 }, { width: 20 }, { width: 12 }, { width: 16 }];

  const orgs = rows<{ name: string }>(db(), "SELECT name FROM organizations WHERE status='active' ORDER BY name");
  const orgSheet = workbook.addWorksheet("组织名称");
  orgSheet.addRow(["本系统现有组织（部门列按名称匹配）"]);
  for (const org of orgs) orgSheet.addRow([org.name]);
  orgSheet.getRow(1).font = { bold: true };
  orgSheet.getColumn(1).width = 32;

  const buffer = await workbook.xlsx.writeBuffer();
  return new Response(buffer as ArrayBuffer, {
    status: 200,
    headers: {
      "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "content-disposition": 'attachment; filename="member-import-template.xlsx"',
      "cache-control": "no-store",
    },
  });
}
