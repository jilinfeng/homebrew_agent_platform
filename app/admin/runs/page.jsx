import { headers } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Search } from "lucide-react";
import { adminSession } from "../../../src/admin/auth.js";
import { runConfiguration } from "../../../src/admin/configuration.js";
import { operationLabels, operationRuns, operationsTimeline, opsFilters, runKinds, runStatuses } from "../../../src/admin/operations-center.js";
import { RequestError } from "../../../src/workbench/request.js";
import { WorkbenchPickerField } from "../../workbench-picker.jsx";
import { AdminShell, InvalidFilters, PageHeader, Pagination, Timestamp, url } from "../components.jsx";
import { RunActionForm } from "./actions.jsx";

const path = "/admin/runs";
const eventNames = { created: "创建运行", started: "开始执行", chatEvent: "运行与审批",
  usage: "用量记录", artifact: "产物交付", notification: "通知投递", operation: "运维操作", finished: "结束运行" };
const detailNames = { model: "模型", status: "状态", approval: "审批 ID", decision: "决策", outcome: "审批结果",
  metric: "类型", tool: "工具", state: "账本状态", tokens: "Token", quality: "用量来源", id: "产物 ID",
  format: "类型", size: "字节", attempts: "尝试次数", event: "通知事件", action: "动作", result: "结果" };
const errorLabels = {
  timeout: "执行超时", interrupted: "执行中断", stopped: "运行已停止", approvalOutcomeUnknown: "外部写入结果待核对",
  publishFailed: "产物交付失败", resourceStorageFull: "存储触顶", artifactDeliveryExpired: "产物暂存已过期",
  toolDisabled: "工具已停用", schedulePaused: "调度暂停期间错过触发", scriptFailed: "脚本执行失败",
  scriptUnavailable: "脚本监督程序不可用", chatSandboxUnavailable: "沙箱不可用",
  resourceWorkspaceQueueFull: "工作区队列已满", resourceGlobalQueueFull: "全局队列已满", deliveryFailed: "任务交付失败",
};
const values = { ...runStatuses, ...operationLabels, approve: "批准", reject: "拒绝", executed: "已执行",
  unknown: "待核对", rejected: "已拒绝", expired: "已过期", changed: "目标已变更", disabled: "已停用",
  model: "模型调用", tool: "工具调用", settled: "已结算", reserved: "已预留", started: "已开始",
  denied: "额度不足", released: "已释放", reported: "已回报", estimated: "估算",
  reclaimSandboxResult: "沙箱回收完成", sending: "发送中", pending: "待发送", retrying: "等待重试", sent: "已发送",
  approval: "待审批", succeeded: "成功", requested: "已请求" };

async function RunTimeline({ session, run }) {
  const { workspaceId, id, kind } = run;
  const [timeline, config] = await Promise.all([
    operationsTimeline(session, workspaceId, kind, id), runConfiguration(session, workspaceId, id, kind),
  ]);
  const actions = [
    timeline.canCancel && "cancelRun",
    timeline.opsPaused != null && (timeline.opsPaused ? "resumeSchedule" : "pauseSchedule"),
    timeline.canRetry && "retryDelivery",
    timeline.canReview && "reviewApplied", timeline.canReview && "reviewNotApplied",
    timeline.canReclaim && !timeline.reclaim?.requestedAt && "reclaimSandbox",
  ].filter(Boolean);
  const versions = config ? [
    ["平台配置版本", config.platformVersion], ["工作区配置版本", config.workspaceVersion],
    ["Skill 版本", config.skillVersion], ["模型凭据版本", config.modelCredential],
    ["搜索凭据版本", config.webCredential], ["Context7 凭据版本", config.context7Credential],
  ].filter(([, value]) => value) : [];
  return <section className="admin-panel admin-detail">
    <div className="admin-detail-header">
      <div><h2>运行时间线</h2><p className="admin-id">{id}</p></div>
      <div className="admin-header-actions">
        <Link className="admin-secondary" href={url("/admin", { workspace: workspaceId, run: id })}>工作区诊断</Link>
        <Link className="admin-secondary" href={url("/admin/configuration", { workspace: workspaceId })}>连接器配置</Link>
        <Link className="admin-secondary" href={url("/admin/usage", { workspace: workspaceId, run: id, kind })}>用量明细</Link>
      </div>
    </div>
    {versions.length > 0 && <dl>{versions.map(([label, version]) => <div key={label}><dt>{label}</dt>
      <dd className="admin-id">{version}</dd></div>)}</dl>}
    {timeline.lastError && <p>{errorLabels[timeline.lastError]}</p>}
    {timeline.reclaim && <p role="status">沙箱回收 {timeline.reclaim.result === "reclaimed" ? "已完成" :
      timeline.reclaim.result === "retrying" ? "等待重试" : "等待 Worker 处理"}</p>}
    <RunActionForm workspace={workspaceId} id={id} kind={kind} actions={actions} labels={operationLabels} />
    <table className="admin-table">
      <thead><tr><th scope="col">时间 UTC+8</th><th scope="col">事件</th><th scope="col">摘要</th></tr></thead>
      <tbody>{timeline.events.map(({ at, ord, event, detail }, index) => <tr key={`${at}/${ord}/${index}`}>
        <td className="admin-date"><Timestamp date={new Date(at)} /></td><td>{eventNames[event]}</td>
        <td>{Object.entries(detail).map(([name, value]) => <span key={name} className="admin-cell-note">
          {detailNames[name]} · {Object.hasOwn(values, value) ? values[value] : value}
        </span>)}</td>
      </tr>)}</tbody>
    </table>
  </section>;
}

export default async function RunsPage({ searchParams }) {
  const session = await adminSession(await headers());
  if (!session) redirect("/admin");
  let filters;
  try { filters = opsFilters(new URLSearchParams(await searchParams)); }
  catch (error) {
    if (!(error instanceof RequestError)) throw error;
    return <AdminShell email={session.email} current="runs"><InvalidFilters path={path} /></AdminShell>;
  }
  const result = await operationRuns(session, filters);
  return <AdminShell email={session.email} current="runs">
    <PageHeader title="运行中心" />
    <section className="admin-panel" aria-label="运行列表">
      <form className="admin-filters admin-usage-filters" action={path}>
        <label>工作区 ID<input name="workspace" maxLength={36} defaultValue={filters.workspace ?? ""} /></label>
        <label>运行 ID<input name="run" maxLength={36} defaultValue={filters.run ?? ""} /></label>
        <WorkbenchPickerField label="类型" name="kind" defaultValue={filters.kind ?? ""}
          options={[{ value: "", label: "全部" }, ...Object.entries(runKinds).map(([value, label]) => ({ value, label }))]} />
        <WorkbenchPickerField label="状态" name="status" defaultValue={filters.status ?? ""}
          options={[{ value: "", label: "全部" }, ...Object.entries(runStatuses).map(([value, label]) => ({ value, label }))]} />
        <button className="admin-primary" type="submit"><Search size={16} />查询</button>
      </form>
      {result.items.length ? <table className="admin-table">
        <thead><tr><th scope="col">运行 / 工作区</th><th scope="col">类型 / 模型</th><th scope="col">状态</th><th scope="col">创建时间 UTC+8</th></tr></thead>
        <tbody>{result.items.map((run) => <tr key={`${run.kind}/${run.id}`}>
          <td><Link className="admin-id admin-action" href={url(path, { workspace: run.workspaceId, run: run.id, kind: run.kind })}>{run.id}</Link>
            <Link className="admin-id admin-cell-note" href={url(path, { workspace: run.workspaceId })}>{run.workspaceId}</Link></td>
          <td>{runKinds[run.kind]} · {run.model}</td>
          <td><span className={`admin-status admin-status-${run.status}`}>{runStatuses[run.status]}</span>
            {run.cancelling && ["queued", "running", "publishing"].includes(run.status) ? <span className="admin-cell-note">正在取消</span>
              : run.waitingApproval && <span className="admin-cell-note">等待人工确认</span>}</td>
          <td className="admin-date"><Timestamp date={new Date(run.createdAt)} /></td>
        </tr>)}</tbody>
      </table> : <p className="admin-empty">未找到匹配的运行。</p>}
      <Pagination path={path} filters={filters} hasMore={result.hasMore} />
    </section>
    {filters.run && result.items.length === 1 && <RunTimeline session={session} run={result.items[0]} />}
  </AdminShell>;
}
