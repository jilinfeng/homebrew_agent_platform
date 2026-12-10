"use client";

import { useEffect, useRef, useState } from "react";
import { Users, X } from "lucide-react";

export const memberCopy = {
  "zh-CN": {
    title: "成员管理", personal: "个人工作区", noWorkspace: "当前账号没有可访问的工作区",
    owner: "所有者", admin: "管理员", member: "成员", email: "已开通账号的邮箱",
    memberAction: "设为成员", adminAction: "设为管理员", remove: "移除成员", transfer: "转移所有权",
    action: "操作", apply: "保存", close: "关闭", loading: "正在加载成员…", saved: "成员权限已更新",
    confirm: "确定将所有权转给此成员？你将成为管理员。",
    errors: { forbidden: "当前角色无权执行此操作", notFound: "未找到符合条件的账号或成员", unknown: "暂时无法更新成员权限" },
  },
  en: {
    title: "Manage members", personal: "Personal workspace", noWorkspace: "No workspace is available for this account",
    owner: "Owner", admin: "Admin", member: "Member", email: "Existing account email",
    memberAction: "Set as member", adminAction: "Set as admin", remove: "Remove member", transfer: "Transfer ownership",
    action: "Action", apply: "Save", close: "Close", loading: "Loading members…", saved: "Member permissions updated",
    confirm: "Transfer ownership to this member? Your role will change to admin.",
    errors: { forbidden: "Your role cannot perform this action", notFound: "No eligible account or member was found", unknown: "Could not update member permissions" },
  },
};

const endpoint = "/api/workspaces/members";

export default function MembersDialog({ api, locale, role, onChange, onClose }) {
  const dialog = useRef(null);
  const [members, setMembers] = useState(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const copy = memberCopy[locale];

  useEffect(() => {
    const element = dialog.current;
    const controller = new AbortController();
    element.showModal();
    api(endpoint, { signal: controller.signal }).then(setMembers).catch((error) => {
      if (!controller.signal.aborted) setStatus(error.message);
    });
    return () => { controller.abort(); element.close(); };
  }, [api]);

  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const data = Object.fromEntries(new FormData(form));
    if (data.action === "transfer" && !window.confirm(copy.confirm)) return;
    setBusy(true);
    setStatus("");
    try {
      await api(endpoint, { data });
      form.reset();
      setMembers(await api(endpoint));
      await onChange();
      setStatus("saved");
    } catch (error) {
      setStatus(error.message);
    } finally {
      setBusy(false);
    }
  }

  return <dialog ref={dialog} className="search-dialog" aria-label={copy.title} onCancel={onClose}>
    <div className="dialog-inner">
      <div className="dialog-field">
        <Users size={19} /><strong>{copy.title}</strong>
        <button type="button" className="icon-button dialog-close" aria-label={copy.close} onClick={onClose}><X size={19} /></button>
      </div>
      <div className="dialog-results">
        {members ? <ul className="file-list">{members.map(({ email, role }) =>
          <li key={email}>{email} · {copy[role]}</li>
        )}</ul> : !status && <p role="status">{copy.loading}</p>}
        <form className="automation-form" onSubmit={submit}>
          <label>{copy.email}<input type="email" name="email" maxLength={254} required /></label>
          <label>{copy.action}<select name="action">
            <option value="member">{copy.memberAction}</option>
            {role === "owner" && <option value="admin">{copy.adminAction}</option>}
            <option value="remove">{copy.remove}</option>
            {role === "owner" && <option value="transfer">{copy.transfer}</option>}
          </select></label>
          <button type="submit" className="automation-primary" disabled={busy}>{copy.apply}</button>
        </form>
        {status && <p role="status">{status === "saved" ? copy.saved : copy.errors[status] ?? copy.errors.unknown}</p>}
      </div>
    </div>
  </dialog>;
}
