import Workbench from "./workbench.jsx";

export const dynamic = "force-dynamic";

export default function Page() {
  const configuredModels = process.env.WORKBENCH_MODEL_IDS?.split(",").map((id) => id.trim()) ?? [];
  return <Workbench configuredModels={configuredModels} chatSandbox={process.env.P5_CHAT_SANDBOX !== "0"} />;
}
