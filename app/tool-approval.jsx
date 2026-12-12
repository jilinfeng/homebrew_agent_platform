"use client";

import { memo, useId, useState } from "react";
import { ChevronRight } from "lucide-react";

function approvalAction(tool, zh) {
  const labels = {
    memory_edit: zh ? "保存记忆" : "Save memory",
    bash: zh ? "运行 Bash" : "Run Bash",
    write: zh ? "覆盖项目文件" : "Overwrite project file",
    edit: zh ? "编辑项目文件" : "Edit project file",
    save_workspace_file: zh ? "保存到工作区" : "Save to workspace",
    write_workspace_file: zh ? "保存到工作区" : "Save to workspace",
  };
  return labels[tool] ?? tool;
}

export const ToolApprovalHistory = memo(function ToolApprovalHistory({ records, locale }) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const zh = locale === "zh-CN";
  const labels = {
    autoApproved: zh ? "已自动批准" : "Automatically approved",
    executed: zh ? "已执行" : "Executed",
    rejected: zh ? "已拒绝" : "Rejected",
    expired: zh ? "已过期" : "Expired",
    cancelled: zh ? "已取消" : "Cancelled",
    unknown: zh ? "待核对" : "Outcome unknown",
    changed: zh ? "目标已变化" : "Target changed",
    failed: zh ? "执行失败" : "Failed",
    disabled: zh ? "工具已停用" : "Tool disabled",
  };
  const counts = new Map();
  for (const { outcome } of records) counts.set(outcome, (counts.get(outcome) ?? 0) + 1);
  return <div className="turn-detail tool-approval-history">
    <button type="button" className="turn-detail-toggle" aria-expanded={open} aria-controls={listId}
      onClick={() => setOpen(!open)}>
      <span>{zh ? "审批记录" : "Approval history"}{Array.from(counts, ([outcome, count]) => (
        <span key={outcome}> · {labels[outcome] ?? outcome} {zh ? `${count} 项` : `(${count})`}</span>
      ))}</span>
      <ChevronRight size={14} aria-hidden="true" />
    </button>
    <ol className="turn-detail-body" id={listId} hidden={!open} tabIndex={open ? 0 : undefined}>
      {open && records.map(({ id, outcome, tool, target }) => (
        <li key={id}>
          {approvalAction(tool, zh)} · {labels[outcome] ?? outcome}
          {target && <code>{target}</code>}
        </li>
      ))}
    </ol>
  </div>;
});

export function ToolApproval({ approval, decision, locale, workspaceName, decide }) {
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState("");
  const zh = locale === "zh-CN";
  const args = approval.args;
  const content = approval.content ?? args.content;
  const savingWorkspace = ["save_workspace_file", "write_workspace_file"].includes(approval.tool);
  const projectTarget = approval.projectId && !savingWorkspace && args.scope !== "personal";
  const target = approval.tool === "memory_edit" && !projectTarget ? (zh ? "个人记忆（跨项目）" : "Personal memory (all projects)") : projectTarget ? (zh ? "项目" : "Project") : (zh ? "工作区" : "Workspace");
  async function submit(decision) {
    setSubmitted(true);
    setError("");
    try {
      await decide(approval.id, decision);
    } catch (reason) {
      setSubmitted(false);
      setError(reason.message === "approvalUnavailable"
        ? (zh ? "请求已失效或已处理。" : "This request is no longer available.")
        : (zh ? "提交失败，请重试。" : "Could not submit. Try again."));
    }
  }
  return <section className="tool-approval" aria-label={zh ? "工具执行确认" : "Tool approval"}>
    <strong>{decision === "approve" ? (zh ? "正在恢复执行" : "Resuming execution") :
      decision === "reject" ? (zh ? "已拒绝，正在结束本轮" : "Rejected. Ending the run.") : (zh ? "等待人工确认" : "Approval required")}</strong>
    {approval.replaces && <p role="status">{zh
      ? "目标文件、待保存内容或项目文件自上次确认后发生变化，请查看更新后的请求。"
      : "The target, proposed contents, or project files changed after your last decision. Review the updated request."}</p>}
    <p>{approvalAction(approval.tool, zh)} {args.name && <code>{args.name}</code>}</p>
    <small>{target} · {projectTarget ? approval.projectId : workspaceName}</small>
    {args.path && <p>{zh ? "来源文件" : "Source file"} <code>{args.path}</code></p>}
    {args.command && <pre>{args.command}</pre>}
    {approval.before != null && <details><summary>{zh ? "当前文件内容" : "Current contents"}</summary><pre>{approval.before}</pre></details>}
    {content != null && <details open><summary>{zh ? "拟写入内容" : "Proposed contents"}</summary><pre>{content}</pre></details>}
    {args.oldText != null && <><p>{zh ? "将替换以下文本" : "Replace this text"}</p><pre>{args.oldText}</pre>
      <p>{zh ? "替换为" : "With"}</p><pre>{args.newText}</pre></>}
    <p>{zh ? "有效至" : "Expires"} {new Date(approval.expiresAt).toLocaleString(locale)}</p>
    {decision ? <p>{zh ? "决定已提交，等待处理。" : "Decision recorded. Waiting for the worker."}</p> : <div><button disabled={submitted} onClick={() => submit("approve")}>{zh ? "批准这一次" : "Approve once"}</button>
      <button disabled={submitted} onClick={() => submit("reject")}>{zh ? "拒绝并结束本轮" : "Reject and end turn"}</button></div>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
