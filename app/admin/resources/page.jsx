import { headers } from "next/headers";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Search } from "lucide-react";
import { adminSession } from "../../../src/admin/auth.js";
import { listWorkspaces } from "../../../src/admin/operations.js";
import { resourceQuotas } from "../../../src/admin/resources.js";
import { AdminShell, BackLink, InvalidFilters, PageHeader, Timestamp, pageFilters, url } from "../components.jsx";
import { QuotaForm } from "./quota-form.jsx";

const path = "/admin/resources";
const number = new Intl.NumberFormat("zh-CN");
const reason = {
  resourceWorkspaceQueueFull: "工作区队列已满",
  resourceGlobalQueueFull: "全局队列已满",
  resourceStorageFull: "工作区存储空间不足",
  resourceSandboxStorageFull: "沙箱临时空间不足",
  resourceMemoryFull: "沙箱内存触顶",
  resourcePidsFull: "沙箱进程或线程数触顶",
  timeout: "执行超时",
};
const usage = (used, limit) => limit == null ? number.format(used) : `${number.format(used)} / ${number.format(limit)}`;
const saturated = (used, limit) => limit != null && used >= limit;

function Occupancy({ workspace, policy }) {
  const { effective, usage: counts, storage } = policy;
  const entries = workspace ? [
    ["工作区并发", counts.active, effective.concurrency, "并发已满，新运行排队"],
    ["工作区排队", counts.waiting, effective.queue, "队列已满，新运行会被拒绝"],
    ["工作区存储（字节）", storage.bytes, effective.storageBytes, "存储已满，暂停新增写入"],
  ] : [];
  entries.push(
    ["全局并发", counts.globalActive, effective.globalConcurrency, "并发已满，新运行排队"],
    ["全局排队", counts.globalWaiting, effective.globalQueue, "队列已满，新运行会被拒绝"],
  );
  return <table className="admin-table">
    <thead><tr><th scope="col">资源</th><th scope="col">当前用量 / 上限</th><th scope="col">状态</th></tr></thead>
    <tbody>{entries.map(([label, used, limit, full]) => <tr key={label}>
      <td>{label}</td><td>{usage(used, limit)}</td>
      <td>{saturated(used, limit) ? <span className="admin-status admin-status-failed">{full}</span>
        : limit == null ? "未设上限" : "有可用额度"}</td>
    </tr>)}</tbody>
  </table>;
}

export default async function ResourcesPage({ searchParams }) {
  const session = await adminSession(await headers());
  if (!session) redirect("/admin");
  const filters = pageFilters(await searchParams);
  if (!filters) return <AdminShell email={session.email} current="resources">
    <InvalidFilters path={path} message="请检查工作区 ID。" />
  </AdminShell>;
  const { workspace } = filters;
  const space = workspace && (await listWorkspaces(session, { workspace })).items[0];
  if (workspace && !space) notFound();
  const policy = await resourceQuotas(session, workspace);
  return <AdminShell email={session.email} current="resources">
    {workspace && <BackLink href={path}>返回平台资源配额</BackLink>}
    <PageHeader title="资源配额" description={space ? space.email : "全局用量和各工作区的默认限制"} />
    <section className="admin-panel" aria-label="当前资源用量">
      <form className="admin-filters" action={path}>
        <label>工作区 ID<input name="workspace" maxLength={36} defaultValue={workspace ?? ""} placeholder="输入工作区 ID" /></label>
        <button className="admin-primary" type="submit"><Search size={16} />查询</button>
      </form>
      <Occupancy workspace={workspace} policy={policy} />
    </section>
    <QuotaForm key={`${workspace}/${policy.version}/${policy.platformVersion}`} workspace={workspace} policy={policy} />
    <section className="admin-panel admin-usage-budget" aria-label="最近触顶">
      <h2>最近触顶</h2>
      {policy.recent.length ? <table className="admin-table">
        <thead><tr><th scope="col">时间 UTC+8</th><th scope="col">运行 ID</th><th scope="col">原因</th></tr></thead>
        <tbody>{policy.recent.map((item) => <tr key={`${item.kind}/${item.id}/${item.error}`}>
          <td><Timestamp date={new Date(item.at)} /></td>
          <td><Link href={url("/admin", { workspace: item.workspaceId, run: item.id, kind: item.kind })} className="admin-id">{item.id}</Link></td>
          <td>{reason[item.error]}</td>
        </tr>)}</tbody>
      </table> : <p>暂无触顶记录。</p>}
    </section>
  </AdminShell>;
}
