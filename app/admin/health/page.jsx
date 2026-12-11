import { headers } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
import { adminSession } from "../../../src/admin/auth.js";
import { healthOverview } from "../../../src/admin/operations-center.js";
import { AdminShell, PageHeader, Timestamp, url } from "../components.jsx";

const labels = { qwen: "Qwen", deepseek: "DeepSeek", glm: "GLM", context7: "Context7", feishu: "飞书" };
const date = (value) => value ? new Date(value) : null;

export default async function HealthPage() {
  const session = await adminSession(await headers());
  if (!session) redirect("/admin");
  const health = await healthOverview(session);
  const queued = health.oldestQueue;
  return <AdminShell email={session.email} current="health">
    <PageHeader title="平台概览" description="告警写入运维日志，页面显示当前状态。" />
    <section className="admin-panel">
      <dl className="admin-usage-summary">
        <div><dt>在线 Worker</dt><dd>{health.onlineWorkers}</dd></div>
        <div><dt>最长排队</dt><dd>{queued ? `${queued.seconds} 秒` : "—"}</dd>
          {queued && <Link href={url("/admin/runs", { workspace: queued.workspaceId, run: queued.id, kind: queued.kind })}>查看运行</Link>}</div>
        <div><dt>24 小时失败 / 超时</dt><dd>{health.failures} / {health.timeouts}</dd>
          <Link href="/admin/runs?status=failed">查看失败运行</Link></div>
        <div><dt>活跃沙箱 / 待回收</dt><dd>{health.sandboxActive} / {health.sandboxOrphans}</dd></div>
      </dl>
    </section>
    <section className="admin-panel admin-detail">
      <h2>备份与恢复演练</h2>
      <dl><div><dt>最近备份校验</dt><dd><Timestamp date={date(health.backup?.recordedAt)} /></dd></div>
        <div><dt>最近恢复演练</dt><dd><Timestamp date={date(health.restore?.recordedAt)} /></dd></div></dl>
    </section>
    <section className="admin-panel admin-detail">
      <h2>Worker 心跳</h2>
      {health.workers.length ? <table className="admin-table">
        <thead><tr><th scope="col">Worker ID</th><th scope="col">最近心跳 UTC+8</th><th scope="col">状态</th></tr></thead>
        <tbody>{health.workers.map((worker) => <tr key={worker.id}>
          <td className="admin-id">{worker.id}</td><td><Timestamp date={date(worker.seen_at)} /></td>
          <td>{worker.online ? "在线" : worker.stopped ? "已停止" : "心跳超时"}</td>
        </tr>)}</tbody>
      </table> : <p>暂无心跳记录。</p>}
    </section>
    <section className="admin-panel admin-detail">
      <h2>连接器状态</h2>
      {health.connectors.length ? <table className="admin-table">
        <thead><tr><th scope="col">连接器</th><th scope="col">最近调用 UTC+8</th><th scope="col">状态</th><th scope="col">工作区</th></tr></thead>
        <tbody>{health.connectors.map((row) => <tr key={`${row.workspaceId}/${row.connector}`}>
          <td>{labels[row.connector] ?? row.connector}</td><td><Timestamp date={date(row.lastAttemptAt)} /></td>
          <td>{row.enabled === false ? "已停用" : row.failing ? "连续 3 次失败"
            : row.lastAttemptAt ? "近期已有观测" : "已绑定，暂无近期调用"}</td>
          <td><Link className="admin-id" href={url("/admin/configuration", { workspace: row.workspaceId,
            tab: row.connector === "feishu" ? "notifications" : row.connector === "context7" ? "mcp" : "models" })}>{row.workspaceId}</Link>
            {row.failing && row.enabled && <span className="admin-cell-note">可在工作区内停用该凭据</span>}</td>
        </tr>)}</tbody>
      </table> : <p>最近 10 分钟暂无调用记录。</p>}
    </section>
  </AdminShell>;
}
