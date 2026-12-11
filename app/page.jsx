import Workbench from "./workbench.jsx";

export const dynamic = "force-dynamic";

export default function Page() {
  return <Workbench chatSandbox={process.env.P5_CHAT_SANDBOX !== "0"} />;
}
