import { operationLabels } from "../../../src/admin/operations-center.js";
import { headers } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Search } from "lucide-react";
import { adminSession } from "../../../src/admin/auth.js";
import { listAudit } from "../../../src/admin/operations.js";
import { AdminShell, InvalidFilters, PageHeader, Pagination, Timestamp, pageFilters, url } from "../components.jsx";

const actions = {
  ...operationLabels, reclaimSandboxResult: "沙箱回收完成",
  usage_budget: "更新预算", resource_policy: "更新资源配额",
  cancelQueuedChat: "取消排队", tool_policy: "更新工具策略", publish_config: "发布配置", rollback_config: "回滚配置",
  credential_bind: "绑定凭据", credential_rotate: "轮换凭据", credential_enable: "启用凭据",
  credential_disable: "停用凭据", credential_revoke: "撤销凭据",
  credential_test: "测试连接",
};

function AuditTable({ items }) {
  if (!items.length) return <p className="admin-empty">未找到匹配的审计记录。</p>;
  return <table className="admin-table admin-audit-table">
    <thead><tr><th scope="col">时间 UTC+8 / 操作者</th><th scope="col">动作 / 变更</th><th scope="col">工作区 / 运行</th><th scope="col">原因</th></tr></thead>
    <tbody>{items.map((entry) => <tr key={entry.id}>
      <td><span className="admin-date"><Timestamp date={entry.createdAt} /></span><span className="admin-cell-note">{entry.operatorEmail}</span></td>
      <td><strong>{actions[entry.action] ?? entry.action}</strong>
        {["succeeded", "applied"].includes(entry.result) && <span className="admin-status admin-status-completed admin-audit-result">成功</span>}
        {entry.result === "requested" && <span className="admin-status admin-audit-result">已请求</span>}
        {entry.result === "failed" && <span className="admin-status admin-status-failed admin-audit-result">失败</span>}
        {entry.changeSummary.tool && <span className="admin-cell-note">{entry.changeSummary.tool} · {entry.changeSummary.disabled ? "停用" : "启用"}</span>}
        {entry.changeSummary.afterVersion && <span className="admin-cell-note admin-id">{entry.changeSummary.provider && `${entry.changeSummary.provider} · `}{entry.changeSummary.afterVersion}</span>}
        {entry.changeSummary.before?.status === "queued" && entry.changeSummary.after?.status === "cancelled" &&
          <span className="admin-cell-note">排队中 → 已取消</span>}</td>
      <td>{entry.workspaceId ? <Link href={url("/admin", { workspace: entry.workspaceId })} className="admin-id">{entry.workspaceId}</Link>
        : <Link href="/admin/configuration">平台默认配置</Link>}
        {entry.runId && <Link href={url("/admin", { workspace: entry.workspaceId, run: entry.runId })} className="admin-id admin-cell-note">{entry.runId}</Link>}</td>
      <td className="admin-reason">{entry.reason}</td>
    </tr>)}</tbody>
  </table>;
}

export default async function AuditPage({ searchParams }) {
  const session = await adminSession(await headers());
  if (!session) redirect("/admin");
  const filters = pageFilters(await searchParams);
  const result = filters && await listAudit(session, filters);
  return <AdminShell email={session.email} current="audit">
    <PageHeader title="平台审计" description="按工作区或运行 ID 查询运维操作。" />
    {filters ? <section className="admin-panel" aria-label="审计记录">
      <form className="admin-filters" action="/admin/audit">
        <label>工作区 ID<input name="workspace" defaultValue={filters.workspace ?? ""} maxLength={36} placeholder="输入工作区 ID" /></label>
        <label>运行 ID<input name="run" defaultValue={filters.run ?? ""} maxLength={36} placeholder="输入运行 ID" /></label>
        <button className="admin-primary" type="submit"><Search size={16} />查询</button>
        {(filters.workspace || filters.run) && <Link className="admin-secondary" href="/admin/audit">清除筛选</Link>}
      </form>
      <AuditTable items={result.items} />
      <Pagination path="/admin/audit" filters={{ workspace: filters.workspace, run: filters.run, page: filters.page }} hasMore={result.hasMore} />
    </section> : <InvalidFilters path="/admin/audit" />}
  </AdminShell>;
}
