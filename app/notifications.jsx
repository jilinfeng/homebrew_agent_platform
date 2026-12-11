"use client";

import { useEffect, useState } from "react";

export const notificationCopy = {
  "zh-CN": {
    title: "通知", subscription: "飞书通知订阅", history: "投递记录", save: "保存", saved: "订阅已保存",
    connected: "飞书已连接", disconnected: "当前工作区未启用飞书。可由管理员在后台配置。",
    approvals: "待人工确认", failures: "运行失败", completions: "运行完成",
    approval: "待人工确认", failed: "运行失败", completed: "运行完成",
    empty: "暂无投递记录。", loading: "正在加载通知…", unavailable: "暂时无法加载或保存通知。",
    invalidLink: "此通知链接不可访问。", open: "查看运行", details: "投递详情", event: "事件 ID",
    destination: "投递渠道", attempts: "尝试次数", next: "下次重试", refresh: "刷新",
    states: { pending: "待发送", sending: "发送中", retrying: "等待重试", sent: "已发送",
      failed: "投递失败", unknown: "结果待核对", skipped: "已跳过" },
    reasons: { accepted: "飞书已接收", rateLimited: "飞书限流", providerTimeout: "飞书响应超时",
      workerInterrupted: "发送期间 Worker 中断", approvalSettled: "审批已处理或已过期", unsubscribed: "订阅已关闭",
      destinationUnavailable: "渠道已停用或目标已更换", connectFailed: "无法建立连接", requestRejected: "飞书拒绝请求",
      providerRejected: "飞书拒绝投递", invalidCredential: "渠道凭据不可用", responseLost: "连接中断",
      invalidResponse: "无法确认飞书响应", unconfirmedResponse: "飞书未确认接收", deliveryInterrupted: "投递中断" },
  },
  en: {
    title: "Notifications", subscription: "Feishu subscriptions", history: "Delivery history", save: "Save", saved: "Subscriptions saved",
    connected: "Feishu connected", disconnected: "Feishu is disabled for this workspace. An administrator can configure it.",
    approvals: "Approval requested", failures: "Run failed", completions: "Run completed",
    approval: "Approval requested", failed: "Run failed", completed: "Run completed",
    empty: "No deliveries yet.", loading: "Loading notifications…", unavailable: "Could not load or save notifications.",
    invalidLink: "This notification link is unavailable.", open: "Open run", details: "Delivery details", event: "Event ID",
    destination: "Delivery channel", attempts: "Attempts", next: "Next retry", refresh: "Refresh",
    states: { pending: "Pending", sending: "Sending", retrying: "Scheduled for retry", sent: "Sent",
      failed: "Delivery failed", unknown: "Review required", skipped: "Skipped" },
    reasons: { accepted: "Accepted by Feishu", rateLimited: "Feishu rate limit", providerTimeout: "Feishu response timed out",
      workerInterrupted: "Worker interrupted during delivery", approvalSettled: "Approval was resolved or expired", unsubscribed: "Subscription disabled",
      destinationUnavailable: "Channel disabled or destination changed", connectFailed: "Could not connect", requestRejected: "Feishu rejected the request",
      providerRejected: "Feishu rejected delivery", invalidCredential: "Channel credentials unavailable", responseLost: "Connection interrupted",
      invalidResponse: "Feishu response could not be verified", unconfirmedResponse: "Feishu did not confirm receipt",
      deliveryInterrupted: "Delivery interrupted" },
  },
};

const endpoint = "/api/notifications";
const date = (value, locale) => new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(new Date(value));

export default function Notifications({ api, locale }) {
  const copy = notificationCopy[locale];
  const [history, setHistory] = useState(null);
  const [form, setForm] = useState(null);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    api(endpoint, { signal: controller.signal }).then((data) => {
      if (controller.signal.aborted) return;
      setHistory(data);
      setForm((current) => current ?? data.preferences);
      setNotice((current) => current === "unavailable" ? "" : current);
    }, () => { if (!controller.signal.aborted) setNotice("unavailable"); });
    return () => controller.abort();
  }, [api, revision]);

  async function save(event) {
    event.preventDefault();
    setBusy(true);
    try {
      const preferences = await api(endpoint, { data: form });
      setForm(preferences);
      setNotice("saved");
      setRevision((value) => value + 1);
    } catch {
      setNotice("unavailable");
    } finally {
      setBusy(false);
    }
  }

  return <div className="automation-view">
    <section className="automation-content" aria-labelledby="notification-title">
      <div className="automation-heading"><h1 id="notification-title">{copy.title}</h1>
        <button type="button" className="automation-button" onClick={() => setRevision((value) => value + 1)}>{copy.refresh}</button>
      </div>
      {notice && <p role="status">{copy[notice]}</p>}
      {form && history && <form className="notification-form" onSubmit={save}>
        <h2>{copy.subscription}</h2>
        <p>{history.preferences.connected ? copy.connected : copy.disconnected}</p>
        <fieldset disabled={busy} aria-label={copy.subscription}>
          {["approvals", "failures", "completions"].map((field) => <label key={field}>
            <input type="checkbox" checked={form[field]} onChange={(event) => setForm({ ...form, [field]: event.target.checked })} />
            {copy[field]}
          </label>)}
        </fieldset>
        <button className="automation-primary" disabled={busy}>{copy.save}</button>
      </form>}
      <h2>{copy.history}</h2>
      {!history ? <p role="status">{copy.loading}</p> : !history.notifications.length ? <p>{copy.empty}</p> :
        <ul className="automation-list">{history.notifications.map((entry) => <li className="automation-card" key={entry.id}>
          <div className="automation-row">
            <div><h3>{copy[entry.event_type]}</h3>
              <p>{copy.states[entry.status]} · {date(entry.created_at, locale)}</p>
              {entry.result_code && <p>{copy.reasons[entry.result_code] ?? entry.result_code}</p>}
              {entry.next_attempt_at && entry.status === "retrying" && <p>{copy.next} · {date(entry.next_attempt_at, locale)}</p>}
            </div>
            <a className="automation-button" href={`/?notice=${entry.id}`}>{copy.open}</a>
          </div>
          <details className="notification-details">
            <summary>{copy.details} · {copy.attempts} {entry.attempts}</summary>
            <p>{copy.destination} · {locale === "en" ? "Workspace Feishu webhook" : "工作区飞书群机器人"}</p>
            <p>{copy.event} · <code>{entry.event_id}</code></p>
            {entry.deliveries.length > 0 && <ol>{entry.deliveries.map((delivery) => <li key={delivery.attempt}>
              {date(delivery.startedAt, locale)} · {copy.states[delivery.status]}
              {delivery.code && ` · ${copy.reasons[delivery.code] ?? delivery.code}`}
            </li>)}</ol>}
          </details>
        </li>)}</ul>}
    </section>
  </div>;
}
