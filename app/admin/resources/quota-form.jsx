"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { globalResource, resourceLimits } from "../../../src/resources/limits.js";

const messages = {
  staleResourcePolicy: "配额已更新，请刷新后再编辑。",
  invalidResourcePolicy: "请检查配额的数值范围。",
  invalidReason: "请填写变更原因。",
};

export function QuotaForm({ workspace, policy }) {
  const router = useRouter();
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const fields = resourceLimits.filter(([key]) => !workspace || !globalResource(key));

  async function save(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const limits = Object.fromEntries(fields.flatMap(([key]) => {
      const value = form.get(key);
      return value === "" ? [] : [[key, Number(value)]];
    }));
    setBusy(true);
    setNotice("");
    try {
      const response = await fetch(workspace ? `/api/admin/resources?workspace=${workspace}` : "/api/admin/resources", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ limits, reason: form.get("reason"), expectedVersion: policy.version,
          expectedPlatformVersion: policy.platformVersion }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(messages[result.error] ?? "无法保存资源配额。");
      setNotice("资源配额已保存。");
      router.refresh();
    } catch (error) { setNotice(error.message); }
    finally { setBusy(false); }
  }

  return <section className="admin-panel admin-usage-budget">
    <h2>{workspace ? "工作区覆盖值" : "平台默认值"}</h2>
    <p>{workspace ? "留空继承平台默认值。" : "清空已修改的值可恢复内置默认值。全局排队和工作区存储默认不设上限。"}</p>
    <form method="post" onSubmit={save}>
      <fieldset className="admin-usage-budget-fields" disabled={busy}>
        {fields.map(([key, label, min, max]) => <label key={key}>{label}
          <input name={key} type="number" min={min} max={max} step={1} defaultValue={policy.limits[key] ?? ""}
            placeholder={String(policy.platform[key] ?? "未设上限")} />
          <small>{workspace && `平台 ${policy.platform[key] ?? "未设上限"} · `}生效 {policy.effective[key] ?? "未设上限"}</small>
        </label>)}
        <label>变更原因<input name="reason" maxLength={500} required /></label>
        <div><button className="admin-primary" type="submit">保存配额</button></div>
        {notice && <p role="status">{notice}</p>}
      </fieldset>
    </form>
  </section>;
}
