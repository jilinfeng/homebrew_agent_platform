import { headers } from "next/headers";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Search } from "lucide-react";
import { adminSession } from "../../../src/admin/auth.js";
import { listWorkspaces } from "../../../src/admin/operations.js";
import { usageBudget, usageFilters, usageKinds, usageReport } from "../../../src/admin/usage.js";
import { models } from "../../../src/agent-runtime/model-options.js";
import { budgetErrors } from "../../../src/usage/limits.js";
import { RequestError } from "../../../src/workbench/request.js";
import { WorkbenchPickerField } from "../../workbench-picker.jsx";
import { AdminShell, BackLink, InvalidFilters, PageHeader, Pagination, Timestamp, url } from "../components.jsx";
import { BudgetForm } from "./budget-form.jsx";

const path = "/admin/usage";
const modelNames = { qwen: "Qwen", glm: "GLM", deepseek: "DeepSeek" };
const states = { reserved: "已预留", started: "执行中", settled: "已结算", released: "已释放", denied: "预算不足" };
const quality = { reported: "供应商回报", estimated: "估算", unknown: "未知，按预留占额" };
const number = new Intl.NumberFormat("zh-CN");

function UsageFilters({ filters, budget }) {
  return <form className="admin-filters admin-usage-filters" action={path}>
    <label>工作区 ID<input name="workspace" defaultValue={filters.workspace ?? ""} placeholder="全部工作区" maxLength={36} /></label>
    <label>运行 ID<input name="run" defaultValue={filters.run ?? ""} placeholder="全部运行" maxLength={36} /></label>
    <label>月份<input type="month" name="month" defaultValue={filters.month ?? (filters.run ? "" : budget.month)} /></label>
    <WorkbenchPickerField label="运行类型" name="kind" defaultValue={filters.kind ?? ""}
      options={[{ value: "", label: "全部" }, ...Object.entries(usageKinds).map(([value, label]) => ({ value, label }))]} />
    <WorkbenchPickerField label="模型" name="model" defaultValue={filters.model ?? ""}
      options={[{ value: "", label: "全部" }, ...models.map((value) => ({ value, label: modelNames[value] }))]} />
    <button className="admin-primary" type="submit"><Search size={16} />查询</button>
  </form>;
}

function Summary({ summary }) {
  return <dl className="admin-usage-summary">
    <div><dt>计入预算的 Token</dt><dd>{number.format(summary.tokens)}</dd>
      <small>供应商回报 {number.format(summary.reportedTokens)}<br />估算 {summary.estimated} 笔 · 未知 {summary.unknown} 笔</small></div>
    <div><dt>模型调用</dt><dd>{number.format(summary.modelCalls)}</dd></div>
    <div><dt>工具调用</dt><dd>{number.format(summary.toolCalls)}</dd></div>
    <div><dt>当前预留 Token</dt><dd>{number.format(summary.reservedTokens)}</dd>
      <small>预留调用 {summary.reservedCalls} · 已拦截 {summary.denied}</small></div>
  </dl>;
}

function UsageTable({ items }) {
  if (!items.length) return <p className="admin-empty">没有匹配的用量记录。</p>;
  return <table className="admin-table">
    <thead><tr><th scope="col">时间 UTC+8</th><th scope="col">工作区 / 运行</th><th scope="col">调用</th><th scope="col">Token</th><th scope="col">状态</th></tr></thead>
    <tbody>{items.map((row) => <tr key={row.id}>
      <td className="admin-date"><Timestamp date={new Date(row.createdAt)} /></td>
      <td><Link className="admin-id" href={url(path, { workspace: row.workspaceId })}>{row.workspaceId}</Link>
        <Link className="admin-id admin-cell-note" href={url(path, { workspace: row.workspaceId, run: row.runId, kind: row.runType })}>{row.runId}</Link>
        <span className="admin-cell-note">{usageKinds[row.runType]}</span></td>
      <td>{row.metric === "model" ? modelNames[row.model] : row.tool}
        {row.metric === "tool" && <span className="admin-cell-note">{row.model ? `工具 · ${modelNames[row.model]}` : "工具"}</span>}</td>
      <td>{row.metric === "model" && row.state === "settled" ? number.format(row.chargedTokens)
        : row.reservedTokens && ["reserved", "started"].includes(row.state) ? `${number.format(row.reservedTokens)} 预留` : "—"}
        {row.quality && <span className="admin-cell-note">{quality[row.quality]}</span>}</td>
      <td><span className={`admin-status${row.state === "denied" ? " admin-status-failed" : ""}`}>{states[row.state]}</span>
        {budgetErrors[row.outcome] && <span className="admin-cell-note">{budgetErrors[row.outcome]}</span>}</td>
    </tr>)}</tbody>
  </table>;
}

export default async function UsagePage({ searchParams }) {
  const session = await adminSession(await headers());
  if (!session) redirect("/admin");
  let filters;
  try { filters = usageFilters(new URLSearchParams(await searchParams)); }
  catch (error) {
    if (!(error instanceof RequestError)) throw error;
    return <AdminShell email={session.email} current="usage"><InvalidFilters path={path} message="请检查工作区 ID、运行 ID、月份或筛选条件。" /></AdminShell>;
  }
  const { workspace } = filters;
  const [report, space] = await Promise.all([
    usageReport(session, filters), workspace && listWorkspaces(session, { workspace }).then(({ items }) => items[0]),
  ]);
  if (workspace && !space) notFound();
  const budget = await usageBudget(session, workspace);
  return <AdminShell email={session.email} current="usage">
    {workspace && <BackLink href={path}>返回平台用量</BackLink>}
    <PageHeader title="用量与预算" description={space ? space.email : "平台用量及工作区默认预算"}>
      <span className="admin-usage-cycle">当前周期 {budget.month} · {budget.timezone}<br />下次重置 <Timestamp date={new Date(budget.resetAt)} />（UTC+8）</span>
    </PageHeader>
    <section className="admin-panel" aria-label="用量账本">
      <UsageFilters filters={filters} budget={budget} />
      <Summary summary={report.summary} />
      <UsageTable items={report.items} />
      <Pagination path={path} filters={filters} hasMore={report.hasMore} />
    </section>
    <BudgetForm key={`${workspace}/${budget.version}/${budget.platformVersion}`} workspace={workspace} budget={budget} />
  </AdminShell>;
}
