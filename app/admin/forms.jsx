"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { LogOut, Shield } from "lucide-react";

async function post(path, data) {
  const response = await fetch(path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
  });
  if (!response.ok) {
    const result = await response.json().catch(() => null);
    const code = response.status === 429 ? "rateLimited" : result?.error || "unavailable";
    throw new Error(code);
  }
}

export function SignIn() {
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(event) {
    event.preventDefault();
    setBusy(true);
    setNotice("");
    try {
      await post("/api/admin/auth/sign-in/email", Object.fromEntries(new FormData(event.currentTarget)));
      window.location.reload();
    } catch (error) {
      setNotice(error.message === "rateLimited" ? "登录尝试过于频繁，请稍后重试。" : "登录失败，请检查管理员账号和密码后重试。");
      setBusy(false);
    }
  }

  return (
    <main className="admin-login">
      <form className="admin-login-card" method="post" onSubmit={submit}>
        <span className="admin-mark"><Shield aria-hidden="true" size={22} /></span>
        <h1>Agent 管理端</h1>
        <p>使用独立的管理员账号登录。</p>
        <label>管理员邮箱<input type="email" name="email" autoComplete="username" required /></label>
        <label>密码<input type="password" name="password" autoComplete="current-password" required /></label>
        <button className="admin-primary" disabled={busy}>{busy ? "登录中…" : "登录"}</button>
        {notice && <p className="admin-error" role="alert">{notice}</p>}
      </form>
    </main>
  );
}

export function SignOut() {
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  async function signOut() {
    setNotice("");
    setBusy(true);
    try {
      await post("/api/admin/auth/sign-out", {});
      window.location.assign("/admin");
    } catch {
      setNotice("退出失败，请重试。");
      setBusy(false);
    }
  }
  return <div>
    <button className="admin-sign-out" type="button" onClick={signOut} disabled={busy}><LogOut size={15} />退出登录</button>
    {notice && <p className="admin-error" role="alert">{notice}</p>}
  </div>;
}

const cancelErrors = {
  invalidReason: "请输入 1 至 500 字的原因，请勿换行或使用控制字符。",
  adminSignInRequired: "管理员会话已过期，请重新登录。",
  runNotQueued: "任务已被领取或已离开排队状态。",
  notFound: "未找到该运行。",
};

export function CancelRun({ workspace, run }) {
  const router = useRouter();
  const dialog = useRef(null);
  const [reason, setReason] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [closed, setClosed] = useState(false);

  async function submit(event) {
    event.preventDefault();
    setBusy(true);
    setNotice("");
    try {
      await post(`/api/admin/workspaces/${workspace}/runs/${run}/cancel`, { reason });
      dialog.current.close();
      setClosed(true);
      router.refresh();
    } catch (error) {
      setNotice(cancelErrors[error.message] || "取消失败，请重试。");
      if (error.message === "runNotQueued" || error.message === "notFound") setClosed(true);
    } finally {
      setBusy(false);
    }
  }

  function open() {
    setNotice("");
    setReason("");
    dialog.current.showModal();
  }

  return <>
    <button className="admin-link-button admin-danger-text" type="button" disabled={closed} onClick={open}>取消排队</button>
    <dialog ref={dialog} className="admin-dialog" aria-labelledby={`cancel-${run}`}
      onCancel={(event) => { if (busy) event.preventDefault(); }}
      onClose={() => { if (closed) router.refresh(); }}>
      <form method="post" onSubmit={submit}>
        <h2 id={`cancel-${run}`}>取消排队中的聊天运行</h2>
        <p className="admin-id">{run}</p>
        <label>取消原因<input autoFocus value={reason} onChange={(event) => setReason(event.target.value)}
          maxLength={500} required disabled={busy || closed} placeholder="原因将写入平台审计" /></label>
        {notice && <p className="admin-error" role="alert">{notice}</p>}
        <div className="admin-dialog-actions">
          <button type="button" className="admin-secondary" disabled={busy} onClick={() => dialog.current.close()}>{closed ? "关闭" : "返回"}</button>
          <button type="submit" className="admin-danger" disabled={busy || closed || !reason.trim()}>{busy ? "提交中…" : "确认取消"}</button>
        </div>
      </form>
    </dialog>
  </>;
}
