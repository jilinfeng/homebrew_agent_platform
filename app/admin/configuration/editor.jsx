"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { controlledTools } from "../../../src/config/options.js";
import { models } from "../../../src/agent-runtime/model-options.js";
import WorkbenchPicker, { WorkbenchPickerField } from "../../workbench-picker.jsx";

const names = { qwen: "Qwen", deepseek: "DeepSeek", glm: "GLM", web: "网页搜索与读取", skills: "工作区 Skill",
  context7: "Context7 MCP", feishu: "飞书通知" };
const tabs = [
  ["models", "模型"], ["skills", "Skill"], ["mcp", "MCP"], ["approvals", "工具与审批"],
  ["notifications", "通知"], ["versions", "版本记录"],
];
const mcpConnectors = ["context7"];
const levels = ["按内置规则", "每次人工确认", "停用"];
const fieldNames = { defaultModel: "默认模型", models: "可用模型", capabilities: "能力", tools: "工具审批策略", skillPins: "Skill 版本" };
const errorText = { staleConfiguration: "配置已更新。请刷新页面后重新预览。", invalidCredential: "请检查凭据格式和变更原因。",
  invalidConfiguration: "请检查默认模型、能力和审批规则。", invalidSkillPin: "所选 Skill 版本不可用。",
  invalidReason: "请输入变更原因。", invalidCredentialState: "该操作与当前绑定状态不符。",
  connectionFailed: "连接测试失败。请检查工作区凭据或服务状态。", connectionDisabled: "请先启用该凭据。" };

async function post(path, data) {
  const response = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });
  const value = await response.json().catch(() => null);
  if (!response.ok) throw new Error(errorText[value?.error] ?? "请求失败，请重试。");
  return value;
}

function sameField(field, value) {
  if (value === null) return "继承 / 未设置";
  if (field === "defaultModel") return names[value] ?? value;
  if (field === "models") return value.map((model) => names[model] ?? model).join("、") || "全部停用";
  return Object.entries(value).map(([key, item]) => {
    const label = names[key] ?? key;
    if (field === "tools") return `${label} · ${levels[item]}`;
    if (field === "capabilities") return `${label} · ${item ? "启用" : "停用"}`;
    return `${label} · ${item === false ? "停用" : item}`;
  }).join("\n") || "继承 / 未设置";
}

function SearchField({ label, value, onChange }) {
  return <label className="admin-config-search">{label}
    <input type="search" value={value} onChange={(event) => onChange(event.target.value)} />
  </label>;
}

function CapabilitySetting({ name, draft, changeSetting, state, workspace }) {
  return <div className="admin-policy-row">
    <span>{names[name] ?? name}{workspace && <small>平台{state.platform.capabilities[name] ? "启用" : "停用"}</small>}</span>
    <WorkbenchPicker label={names[name] ?? name} value={draft.capabilities?.[name] === undefined ? "inherit" : String(Number(draft.capabilities[name]))}
      onChange={(value) => changeSetting("capabilities", name, value === "inherit" ? undefined : value === "1")}
      options={[workspace ? { value: "inherit", label: "继承平台" } : { value: "1", label: "启用" },
        { value: "0", label: "停用" }]} />
  </div>;
}

function ModelPanel({ draft, change, state, workspace, credentials, query, setQuery }) {
  const choices = workspace ? state.platform.models : models;
  const visible = (workspace ? [...new Set([...choices, ...models])] : choices)
    .filter((model) => matches(query, model, names[model]));
  const modelSelection = draft.models ?? choices;
  function updateModel(model, checked) {
    const next = checked ? [...modelSelection, model] : modelSelection.filter((id) => id !== model);
    const defaultModel = next.includes(draft.defaultModel) ? draft.defaultModel : workspace ? undefined : next[0];
    change({ ...draft, models: next, defaultModel });
  }

  return <>
    <div className="admin-resource-filters">
      <WorkbenchPickerField label="默认模型" value={draft.defaultModel ?? ""} onChange={(value) => change({ ...draft, defaultModel: value || undefined })}
        options={[
          ...(workspace ? [{ value: "", label: "继承平台默认" }] : []),
          ...(!workspace && !modelSelection.length ? [{ value: "", label: "先启用模型", disabled: true }] : []),
          ...modelSelection.filter((model) => choices.includes(model)).map((model) => ({ value: model, label: names[model] ?? model })),
        ]}>
        <small className="admin-config-current">当前生效 · {names[state.effective.defaultModel] ?? state.effective.defaultModel ?? "未启用"}</small>
      </WorkbenchPickerField>
      <SearchField label="搜索模型" value={query} onChange={setQuery} />
    </div>
    {workspace && <label className="admin-check admin-inherit-models"><input type="checkbox" checked={draft.models === undefined}
      onChange={(event) => change({ ...draft, models: event.target.checked ? undefined : choices })} />继承平台可用模型</label>}
    <ul className="admin-resource-list" aria-label="模型列表">
      {visible.map((model) => {
        const available = choices.includes(model);
        return <li key={model} className="admin-resource admin-model-resource">
          <label className="admin-check"><input type="checkbox" checked={available && modelSelection.includes(model)}
            disabled={!available || (Boolean(workspace) && draft.models === undefined)}
            onChange={(event) => updateModel(model, event.target.checked)} />{names[model] ?? model}
            {!available && <small>平台已停用</small>}
          </label>
          {workspace && <ProviderCredential workspace={workspace} kind={model} credentials={credentials} />}
        </li>;
      })}
    </ul>
    {!visible.length && <p className="admin-config-empty">{query.trim() ? "没有匹配的模型。" : "当前工作区没有可用的模型。"}</p>}
  </>;
}

function SkillPanel({ draft, changeSetting, state, workspace, query, setQuery }) {
  const grouped = new Map();
  for (const skill of state.skills) {
    if (!grouped.has(skill.name)) grouped.set(skill.name, []);
    grouped.get(skill.name).push(skill);
  }
  const visible = [...grouped].filter(([name, versions]) => matches(query, name) || versions.some(({ version }) => matches(query, version)));
  return <>
    <div className="admin-resource-filters">
      <CapabilitySetting name="skills" {...{ draft, changeSetting, state, workspace }} />
      {workspace && grouped.size > 0 && <SearchField label="搜索 Skill 或版本" value={query} onChange={setQuery} />}
    </div>
    {workspace && <>
      <ul className="admin-resource-list" aria-label="Skill 列表">
        {visible.map(([name, versions]) => <li className="admin-resource" key={name}>
          <div className="admin-policy-row">
            <span>{name}<small>固定版本</small></span>
            <WorkbenchPicker label={`${name} 版本`} value={draft.skillPins?.[name] === false ? "disabled" : draft.skillPins?.[name] ?? "inherit"}
              onChange={(value) => changeSetting("skillPins", name, value === "inherit" ? undefined : value === "disabled" ? false : value)}
              options={[
                { value: "inherit", label: "工作台选择 / 自动匹配" }, { value: "disabled", label: "停用" },
                ...versions.map(({ id, version }) => ({ value: id, label: version })),
              ]} />
          </div>
        </li>)}
      </ul>
      {!visible.length && <p className="admin-config-empty">{query.trim() ? "没有匹配的 Skill。" : "此工作区尚未导入 Skill。"}</p>}
    </>}
  </>;
}

function ApprovalPanel({ draft, changeSetting, state, workspace }) {
  return <div className="admin-resource-list">
    <section className="admin-resource"><CapabilitySetting name="web" {...{ draft, changeSetting, state, workspace }} /></section>
    <section className="admin-resource" aria-label="工具审批规则">
      {controlledTools.map((name) => <div className="admin-policy-row" key={name}>
        <span className="admin-id">{name}{workspace && <small>平台最低要求 · {levels[state.platform.tools[name]]}</small>}</span>
        <WorkbenchPicker label={name} value={draft.tools?.[name] ?? "inherit"}
          onChange={(value) => changeSetting("tools", name, value === "inherit" ? undefined : value)}
          options={[
            ...(workspace ? [{ value: "inherit", label: "继承平台" }] : []),
            ...levels.map((label, value) => ({ value, label, disabled: (name === "memory_edit" && value === 0) || Boolean(workspace && value < state.platform.tools[name]) }))
              .filter(({ value, disabled }) => !disabled || draft.tools?.[name] === value),
          ]} />
      </div>)}
    </section>
  </div>;
}

function ConnectorPanel({ kinds, draft, changeSetting, state, workspace, credentials }) {
  return <ul className="admin-resource-list" aria-label="连接器列表">
    {kinds.map((kind) => <li className="admin-resource" key={kind}>
      <CapabilitySetting name={kind} {...{ draft, changeSetting, state, workspace }} />
      {workspace && <ProviderCredential workspace={workspace} kind={kind} credentials={credentials} />}
    </li>)}
  </ul>;
}

function matches(query, ...values) {
  const term = query.trim().toLowerCase();
  return !term || values.some((value) => value?.toLowerCase().includes(term));
}

export function ConfigurationEditor({ state, workspace, credentials, initialTab }) {
  const router = useRouter();
  const [activeTab, setActiveTab] = useState(tabs.some(([id]) => id === initialTab) ? initialTab : "models");
  const [filters, setFilters] = useState({});
  const previewDialog = useRef(null);
  const [draft, setDraft] = useState(state.document);
  const [restoreVersion, setRestore] = useState(null);
  const [historyLookup, setHistoryLookup] = useState("");
  const [preview, setPreview] = useState(null);
  const [reason, setReason] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const suffix = workspace ? `?workspace=${workspace}` : "";
  const input = { document: draft, restoreVersion, expectedVersion: state.version, expectedPlatformVersion: state.effective.platformVersion };
  const query = filters[activeTab] ?? "";
  const searchProps = { query, setQuery: (value) => setFilters((current) => ({ ...current, [activeTab]: value })) };
  const matchingConnectors = mcpConnectors.filter((kind) => matches(query, kind, names[kind]));

  useEffect(() => {
    if (preview && !previewDialog.current.open) previewDialog.current.showModal();
  }, [preview]);

  function selectTab(id) {
    setActiveTab(id);
    const url = new URL(window.location.href);
    url.searchParams.set("tab", id);
    window.history.replaceState(null, "", url);
  }

  function navigateTabs(event) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const index = tabs.findIndex(([id]) => id === activeTab);
    const target = {
      ArrowLeft: (index - 1 + tabs.length) % tabs.length,
      ArrowRight: (index + 1) % tabs.length,
      Home: 0,
      End: tabs.length - 1,
    }[event.key];
    if (target === undefined) return;
    event.preventDefault();
    const [id] = tabs[target];
    selectTab(id);
    event.currentTarget.querySelector(`[id="config-tab-${id}"]`).focus();
  }

  function change(next) {
    setDraft(next);
    setRestore(null);
    setPreview(null);
    setNotice("");
  }

  function changeSetting(section, key, value) {
    const settings = { ...draft[section] };
    if (value === undefined) delete settings[key];
    else settings[key] = value;
    change({ ...draft, [section]: Object.keys(settings).length ? settings : undefined });
  }

  async function submit(publish) {
    setBusy(true);
    setNotice("");
    try {
      const result = await post(`/api/admin/configuration${publish ? "" : "/preview"}${suffix}`, { ...input, reason });
      if (publish) {
        previewDialog.current.close();
        setReason("");
        setNotice("版本已发布。");
        router.refresh();
      } else setPreview(result);
    } catch (error) { setNotice(error.message); }
    finally { setBusy(false); }
  }

  return <section className="admin-panel admin-configuration">
    <div className="admin-config-header">
      <div className="admin-config-toolbar">
        <div><h2>{workspace ? "工作区覆盖" : "平台默认配置"}</h2><p className="admin-id">{state.version ?? "当前继承平台配置"}</p></div>
        <button className="admin-primary" type="button" disabled={busy} onClick={() => submit(false)}>预览差异</button>
      </div>
      <div className="admin-config-tabs" role="tablist" aria-label="配置分类" onKeyDown={navigateTabs}>
        {tabs.map(([id, title]) => <button key={id} id={`config-tab-${id}`} type="button" role="tab"
          aria-selected={activeTab === id} aria-controls={`config-panel-${id}`} tabIndex={activeTab === id ? 0 : -1}
          onClick={() => selectTab(id)}>{title}</button>)}
      </div>
    </div>
    {restoreVersion && <div className="admin-config-rollback"><p>待回滚版本 <span className="admin-id">{restoreVersion}</span></p>
      <button className="admin-secondary" type="button" onClick={() => { setRestore(null); setPreview(null); setNotice(""); }}>返回编辑</button>
    </div>}
    {notice && !preview && <p role="status" className="admin-feedback">{notice}</p>}
    {tabs.map(([id, title]) => <section key={id} id={`config-panel-${id}`} role="tabpanel" aria-labelledby={`config-tab-${id}`}
      hidden={activeTab !== id} className="admin-config-panel">
      {activeTab === id && (id === "versions" ? <div className="admin-history">
        {state.history.length ? <ol>{state.history.map(({ id: version, sequence, createdAt }) => <li key={version}>
          <span>版本 {sequence}{version === state.version && <small> · 当前</small>}</span>
          <time dateTime={createdAt}>{new Date(createdAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })}</time>
          <code className="admin-id">{version}</code>
          <button className="admin-link-button" type="button" disabled={busy || version === state.version}
            onClick={() => { setRestore(version); setNotice(""); }}>选择回滚</button>
        </li>)}</ol> : <p className="admin-config-empty">此工作区尚未发布配置版本。</p>}
        {state.history.length > 0 && <form className="admin-release" onSubmit={(event) => {
          event.preventDefault();
          setRestore(historyLookup.trim());
          setNotice("");
        }}>
          <label>历史版本 ID<input value={historyLookup} onChange={(event) => setHistoryLookup(event.target.value)} maxLength={36} required /></label>
          <button className="admin-secondary" type="submit" disabled={busy || !historyLookup.trim()}>选择回滚</button>
        </form>}
      </div> : <fieldset className="admin-tab-fields" disabled={busy || Boolean(restoreVersion)} aria-label={title}>
        {id === "models" && <ModelPanel {...{ draft, change, state, workspace, credentials }} {...searchProps} />}
        {id === "skills" && <SkillPanel {...{ draft, changeSetting, state, workspace }} {...searchProps} />}
        {id === "mcp" && <>
          <div className="admin-resource-filters"><SearchField label="搜索 MCP" value={query} onChange={searchProps.setQuery} /></div>
          {matchingConnectors.length
            ? <ConnectorPanel kinds={matchingConnectors} {...{ draft, changeSetting, state, workspace, credentials }} />
            : <p className="admin-config-empty">没有匹配的 MCP 连接器。</p>}
        </>}
        {id === "approvals" && <ApprovalPanel {...{ draft, changeSetting, state, workspace }} />}
        {id === "notifications" && <ConnectorPanel kinds={["feishu"]} {...{ draft, changeSetting, state, workspace, credentials }} />}
      </fieldset>)}
    </section>)}
    <dialog ref={previewDialog} className="admin-dialog admin-config-dialog" aria-labelledby="config-preview-title"
      onClose={() => setPreview(null)} onCancel={(event) => { if (busy) event.preventDefault(); }}>
      {preview && <>
        <h2 id="config-preview-title">配置差异</h2>
        <div className="admin-preview">
          {preview.diff.length ? <table className="admin-table"><thead><tr><th>项目</th><th>当前版本</th><th>拟发布版本</th></tr></thead>
            <tbody>{preview.diff.map(({ field, before, after }) => <tr key={field}><th scope="row">{fieldNames[field]}</th>
              <td>{sameField(field, before)}</td><td>{sameField(field, after)}</td></tr>)}</tbody></table> : <p>配置内容无差异。</p>}
        </div>
        {notice && <p role="status" className="admin-feedback">{notice}</p>}
        {(restoreVersion || preview.diff.length > 0) && <label className="admin-config-reason">变更原因
          <input value={reason} onChange={(event) => setReason(event.target.value)} maxLength={500} disabled={busy} /></label>}
        <div className="admin-dialog-actions">
          <button className="admin-secondary" type="button" disabled={busy} onClick={() => previewDialog.current.close()}>返回配置</button>
          {(restoreVersion || preview.diff.length > 0) && <button className="admin-primary" type="button" disabled={busy || !reason.trim()}
            onClick={() => submit(true)}>{restoreVersion ? "发布回滚版本" : "发布版本"}</button>}
        </div>
      </>}
    </dialog>
  </section>;
}

function CredentialEditor({ workspace, kind, status }) {
  const router = useRouter();
  const [action, setAction] = useState(status.configured ? "rotate" : "bind");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const endpoint = `/api/admin/workspaces/${workspace}/credentials/${kind}`;
  const needsSecret = action === "bind" || action === "rotate";
  const bindingStatus = status.configured ? status.enabled ? "已启用" : "已停用" : "未配置";
  const labels = { bind: "绑定", rotate: "轮换", enable: "启用", disable: "停用", revoke: "撤销" };

  async function update(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const { credential, secret, reason } = Object.fromEntries(new FormData(form));
    setBusy(true);
    setNotice("");
    try {
      await post(endpoint, { action, expectedVersion: status.revision ?? null, credential, secret, reason });
      form.reset();
      setNotice("凭据状态已更新。");
      router.refresh();
    } catch (error) { setNotice(error.message); }
    finally { setBusy(false); }
  }

  async function test() {
    setBusy(true);
    setNotice("");
    try { await post(`${endpoint}/test`, {}); setNotice("连接测试成功。"); }
    catch (error) { setNotice(error.message); }
    finally { setBusy(false); }
  }

  return <details className="admin-credential">
    <summary aria-label={`${names[kind] ?? kind} 凭据，${bindingStatus}`}><strong>凭据</strong><span>{bindingStatus}</span></summary>
    {status.revision && <p className="admin-id">版本 {status.revision}</p>}
    <form method="post" className="admin-credential-form" onSubmit={update}>
      <WorkbenchPickerField label="操作" value={action} onChange={(value) => { setAction(value); setNotice(""); }} disabled={busy}
        options={(status.configured ? ["rotate", status.enabled ? "disable" : "enable", "revoke"] : ["bind"])
          .map((value) => ({ value, label: labels[value] }))} />
      {needsSecret && <label>{kind === "feishu" ? "飞书 Webhook 地址" : "API Key"}
        <input key={action} type="password" name="credential" required maxLength={512} autoComplete="new-password" disabled={busy} /></label>}
      {needsSecret && kind === "feishu" && <label>签名密钥（可选）<input type="password" name="secret" maxLength={512} autoComplete="new-password" disabled={busy} /></label>}
      <label>变更原因<input name="reason" required maxLength={500} disabled={busy} /></label>
      <button className={action === "revoke" ? "admin-danger" : "admin-primary"} type="submit" disabled={busy}>{labels[action]}凭据</button>
      <button className="admin-secondary" type="button" disabled={busy || !status.configured || !status.enabled} onClick={test}>
        {kind === "feishu" ? "发送测试消息" : "测试连接"}
      </button>
    </form>
    {notice && <p role="status" className="admin-feedback">{notice}</p>}
  </details>;
}

function ProviderCredential({ workspace, kind, credentials }) {
  const status = credentials[kind] ?? {};
  return <CredentialEditor key={`${kind}/${status.revision ?? "empty"}`} workspace={workspace} kind={kind} status={status} />;
}
