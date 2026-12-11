"use client";

import { useState } from "react";

export function ToolApproval({ approval, decision, canDecide, locale, workspaceName, decide }) {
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
    <strong>{zh ? "等待人工确认" : "Approval required"}</strong>
    <p>{savingWorkspace ? (zh ? "保存到工作区" : "Save to workspace") : <code>{approval.tool}</code>} {args.name && <code>{args.name}</code>}</p>
    <small>{target} · {projectTarget ? approval.projectId : workspaceName}</small>
    {args.path && <p>{zh ? "来源文件" : "Source file"} <code>{args.path}</code></p>}
    {args.command && <pre>{args.command}</pre>}
    {approval.before != null && <details><summary>{zh ? "当前文件内容" : "Current contents"}</summary><pre>{approval.before}</pre></details>}
    {content != null && <details open><summary>{zh ? "拟写入内容" : "Proposed contents"}</summary><pre>{content}</pre></details>}
    {args.oldText != null && <><p>{zh ? "将替换以下文本" : "Replace this text"}</p><pre>{args.oldText}</pre>
      <p>{zh ? "替换为" : "With"}</p><pre>{args.newText}</pre></>}
    <p>{zh ? "有效至" : "Expires"} {new Date(approval.expiresAt).toLocaleString(locale)}</p>
    {decision ? <p>{zh ? "决定已提交，等待处理。" : "Decision recorded. Waiting for the worker."}</p> : canDecide ? <div><button disabled={submitted} onClick={() => submit("approve")}>{zh ? "批准这一次" : "Approve once"}</button>
      <button disabled={submitted} onClick={() => submit("reject")}>{zh ? "拒绝并结束本轮" : "Reject and end turn"}</button></div>
      : <p>{zh ? "等待发起人处理。" : "Waiting for the requester."}</p>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
