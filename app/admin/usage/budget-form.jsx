"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { budgetLimits } from "../../../src/usage/limits.js";

const messages = { staleBudget: "预算已被更新，请刷新后再编辑。", invalidBudget: "预算必须是大于或等于零的整数。",
  invalidReason: "请填写变更原因。", unavailable: "预算服务暂时不可用。" };

export function BudgetForm({ workspace, budget }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");

  async function save(event) {
    event.preventDefault();
    setNotice("");
    setBusy(true);
    const form = new FormData(event.currentTarget);
    const limits = Object.fromEntries(budgetLimits.flatMap(([key]) => {
      const value = form.get(key);
      return value === "" ? [] : [[key, Number(value)]];
    }));
    try {
      const response = await fetch(`/api/admin/usage/budget${workspace ? `?workspace=${workspace}` : ""}`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ limits, reason: form.get("reason"), expectedVersion: budget.version,
          expectedPlatformVersion: budget.platformVersion }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(messages[result.error] ?? "无法保存预算。");
      setNotice("预算已保存。");
      router.refresh();
    } catch (error) { setNotice(error.message); }
    finally { setBusy(false); }
  }

  return <details className="admin-panel admin-usage-budget">
    <summary>{workspace ? "编辑工作区预算" : "编辑平台默认预算"}</summary>
    <p>{workspace ? "留空继承平台默认值，填写 0 会禁止该类调用。" : "留空持续计量，填写 0 会禁止该类调用。"}</p>
    <form method="post" onSubmit={save}>
      <fieldset className="admin-usage-budget-fields" disabled={busy}>
        {budgetLimits.map(([key, label]) => <label key={key}>{label}
          <input type="number" name={key} defaultValue={budget.limits[key] ?? ""} min={0} max={999999999999} step={1} />
          <small>{workspace && `平台 ${budget.platform[key] ?? "未设上限"} · `}生效 {budget.effective[key] ?? "未设上限"}</small>
        </label>)}
        <label>变更原因<input name="reason" maxLength={500} required /></label>
        <button type="submit" className="admin-primary" disabled={busy}>保存预算</button>
      </fieldset>
    </form>
    {notice && <p role="status">{notice}</p>}
  </details>;
}
