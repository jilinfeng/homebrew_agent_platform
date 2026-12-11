import "./admin.css";

export const metadata = { title: "Agent 管理端" };
export const dynamic = "force-dynamic";

export default function AdminLayout({ children }) {
  return <div className="admin" lang="zh-CN">{children}</div>;
}
