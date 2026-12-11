import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { adminSession } from "../../../src/admin/auth.js";
import { configurationState } from "../../../src/admin/configuration.js";
import { credentialSettings } from "../../../src/admin/credentials.js";
import { listWorkspaces } from "../../../src/admin/operations.js";
import { AdminShell, BackLink, InvalidFilters, PageHeader, pageFilters, url } from "../components.jsx";
import { ConfigurationEditor } from "./editor.jsx";

export default async function ConfigurationPage({ searchParams }) {
  const session = await adminSession(await headers());
  if (!session) redirect("/admin");
  const params = await searchParams;
  const filters = pageFilters(params);
  if (!filters) return <AdminShell email={session.email} current="configuration"><InvalidFilters path="/admin/configuration" /></AdminShell>;
  const { workspace } = filters;
  const space = workspace && (await listWorkspaces(session, { workspace })).items[0];
  if (workspace && !space) notFound();
  const [state, credentials] = await Promise.all([
    configurationState(session, workspace),
    workspace && credentialSettings(session, workspace),
  ]);
  return <AdminShell email={session.email} current="configuration">
    {space && <BackLink href={url("/admin", { workspace })}>返回工作区诊断</BackLink>}
    <PageHeader title={space ? space.email : "模型与能力"} description={space ? `工作区 ${workspace}` : "设置所有工作区继承的默认模型、能力和审批要求。"} />
    <ConfigurationEditor key={`${workspace}/${state.version}/${state.effective.platformVersion}`}
      state={state} workspace={workspace} credentials={credentials ?? {}} initialTab={params.tab} />
  </AdminShell>;
}
