"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { WorkbenchPickerField } from "../../workbench-picker.jsx";

const errors = {
  operationConflict: "运行或任务状态已变化，请刷新后查看。",
  invalidReason: "请填写有效的操作原因。",
  notFound: "运行已不存在。",
};

export function RunActionForm({ workspace, id, kind, actions, labels }) {
  const router = useRouter();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [choice, setChoice] = useState("");
  const action = actions.includes(choice) ? choice : "";
  if (!actions.length) return null;

  async function submit(event) {
    event.preventDefault();
    if (!action || busy) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    setBusy(true);
    setMessage("");
    try {
      const response = await fetch(`/api/admin/operations/${workspace}/${kind}/${id}`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, reason: data.get("reason") }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(errors[result.error] ?? "操作暂时不可用。");
      form.reset();
      setChoice("");
      setMessage("操作已受理，详情和审计会显示处理状态。");
      router.refresh();
    } catch (error) {
      setMessage(error.message);
    } finally {
      setBusy(false);
    }
  }

  return <form className="admin-filters" method="post" onSubmit={submit}>
    <WorkbenchPickerField label="运维操作" value={action} onChange={setChoice} disabled={busy}
      options={[{ value: "", label: "选择操作", disabled: true },
        ...actions.map((value) => ({ value, label: labels[value] })),
      ]} />
    <label>操作原因<input name="reason" required maxLength={500} /></label>
    <button className="admin-primary" type="submit" disabled={busy || !action}>提交</button>
    {message && <p role="status">{message}</p>}
  </form>;
}
