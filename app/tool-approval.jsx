"use client";

import { useState } from "react";

function approvalAction(tool, zh) {
  const labels = {
    bash: zh ? "运行 Bash" : "Run Bash",
    write: zh ? "覆盖项目文件" : "Overwrite project file",
    edit: zh ? "编辑项目文件" : "Edit project file",
    save_workspace_file: zh ? "保存到工作区" : "Save to workspace",
    write_workspace_file: zh ? "保存到工作区" : "Save to workspace",
  };
  return labels[tool] ?? tool;
}

export function ToolApprovalHistory({ records, locale }) {
  const zh = locale === "zh-CN";
  const labels = {
    executed: zh ? "已执行" : "Executed",
    rejected: zh ? "已拒绝" : "Rejected",
    expired: zh ? "已过期" : "Expired",
    cancelled: zh ? "已取消" : "Cancelled",
    unknown: zh ? "待核对" : "Outcome unknown",
    changed: zh ? "目标已变化" : "Target changed",
    failed: zh ? "执行失败" : "Failed",
    disabled: zh ? "工具已停用" : "Tool disabled",
  };
  const automatic = records.filter(({ outcome }) => outcome === "autoApproved");
  return <>
    {records.filter(({ outcome }) => outcome !== "autoApproved").map(({ id, outcome, tool, target }) => (
      <details key={id} className="tool-approval tool-approval-history">
        <summary>{approvalAction(tool, zh)} · {labels[outcome] ?? outcome}</summary>
        {target && <pre>{target}</pre>}
      </details>
    ))}
    {automatic.length > 0 && <details className="tool-approval tool-approval-history">
      <summary>{zh ? `已自动批准 ${automatic.length} 项操作` : `Automatically approved (${automatic.length})`}</summary>
      <ul>{automatic.map(({ id, tool, target }) => <li key={id}>{approvalAction(tool, zh)} {target && <code>{target}</code>}</li>)}</ul>
    </details>}
  </>;
}

export function ToolApproval({ approval, decision, locale, workspaceName, decide }) {
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState("");
  const zh = locale === "zh-CN";
  const args = approval.args;
  const content = approval.content ?? args.content;
  const savingWorkspace = ["save_workspace_file", "write_workspace_file"].includes(approval.tool);
  const projectTarget = approval.projectId && !savingWorkspace;
  const target = projectTarget ? (zh ? "项目" : "Project") : (zh ? "工作区" : "Workspace");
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
      ? "目标文件、待保存内容或工作目录自上次确认后发生变化，请查看更新后的请求。"
      : "The target, proposed contents, or working directory changed after your last decision. Review the updated request."}</p>}
    <p>{approvalAction(approval.tool, zh)} {args.name && <code>{args.name}</code>}</p>
    <small>{target} · {projectTarget ? approval.projectId : workspaceName}</small>
    {projectTarget && <small>{zh ? "工作目录" : "Working directory"} · /{approval.workDir}</small>}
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
