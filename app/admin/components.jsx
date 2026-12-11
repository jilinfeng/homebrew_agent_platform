import Link from "next/link";
import { Activity, ArrowLeft, ChartNoAxesColumn, ChevronLeft, ChevronRight, ClipboardList, Gauge, Settings2, Shield, ListChecks, ListRestart, HeartPulse } from "lucide-react";
import { adminFilters } from "../../src/admin/operations.js";
import { RequestError } from "../../src/workbench/request.js";
import { SignOut } from "./forms.jsx";

export function url(path, filters = {}) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value) params.set(key, value);
  }
  return params.size ? `${path}?${params}` : path;
}

export function pageFilters(searchParams) {
  try {
    return adminFilters(new URLSearchParams(searchParams));
  } catch (error) {
    if (error instanceof RequestError) return null;
    throw error;
  }
}

export function AdminShell({ email, current, children }) {
  return <div className="admin-shell">
    <aside className="admin-sidebar">
      <div className="admin-brand"><span className="admin-mark"><Shield size={20} /></span>Agent 管理端</div>
      <nav aria-label="管理端导航">
        <Link href="/admin/health" aria-current={current === "health" ? "page" : undefined}><HeartPulse size={17} />概览</Link>
        <Link href="/admin/runs" aria-current={current === "runs" ? "page" : undefined}><ListRestart size={17} />运行中心</Link>
        <Link href="/admin" aria-current={current === "workspaces" ? "page" : undefined}><Activity size={17} />工作区诊断</Link>
        <Link href="/admin/configuration" aria-current={current === "configuration" ? "page" : undefined}><Settings2 size={17} />模型与能力</Link>
        <Link href="/admin/usage" aria-current={current === "usage" ? "page" : undefined}><ChartNoAxesColumn size={17} />用量与预算</Link>
        <Link href="/admin/resources" aria-current={current === "resources" ? "page" : undefined}><Gauge size={17} />资源配额</Link>
        <Link href="/admin/evaluations" aria-current={current === "evaluations" ? "page" : undefined}><ListChecks size={17} />评测</Link>
        <Link href="/admin/audit" aria-current={current === "audit" ? "page" : undefined}><ClipboardList size={17} />平台审计</Link>
      </nav>
      <div className="admin-account"><span title={email}>{email}</span><SignOut /></div>
    </aside>
    <main className="admin-main">{children}</main>
  </div>;
}

export function PageHeader({ title, description, children }) {
  return <header className="admin-header">
    <div><h1>{title}</h1>{description && <p>{description}</p>}</div>
    {children && <div className="admin-header-actions">{children}</div>}
  </header>;
}

export function BackLink({ href, children }) {
  return <Link className="admin-back" href={href}><ArrowLeft size={15} />{children}</Link>;
}

export function Pagination({ path, filters, hasMore }) {
  const { page } = filters;
  if (page === 1 && !hasMore) return null;
  return <nav className="admin-pagination" aria-label="分页">
    {page > 1 && <Link href={url(path, { ...filters, page: page - 1 })}><ChevronLeft size={15} />上一页</Link>}
    <span>第 {page} 页</span>
    {hasMore && <Link href={url(path, { ...filters, page: page + 1 })}>下一页<ChevronRight size={15} /></Link>}
  </nav>;
}

export function InvalidFilters({ path, message = "查询条件无效，请检查工作区 ID、运行 ID 或页码。" }) {
  return <div className="admin-panel admin-empty">
    <p role="alert">{message}</p>
    <Link href={path}>重置筛选</Link>
  </div>;
}

const formatter = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  second: "2-digit", hourCycle: "h23",
});

export function Timestamp({ date }) {
  return date ? <time dateTime={date.toISOString()}>{formatter.format(date)}</time> : "—";
}
