// Only the verification Worker loads this shim. Trap all Feishu requests so fixture credentials never leave the host.
const nativeFetch = globalThis.fetch;
const provider = new URL(process.env.QWEN_BASE_URL);
if (provider.hostname !== "127.0.0.1") throw new Error("Expected a loopback provider fixture");

globalThis.fetch = (input, options) => {
  const target = new URL(input instanceof Request ? input.url : input);
  if (target.origin !== "https://open.feishu.cn") return nativeFetch(input, options);
  const id = target.pathname.split("/").at(-1);
  return nativeFetch(new URL(`/test/feishu/${encodeURIComponent(id)}`, provider), options);
};
