export default {
  poweredByHeader: false,
  devIndicators: false,
  serverExternalPackages: ["@earendil-works/pi-coding-agent"],
  outputFileTracingExcludes: {
    "/*": ["./keys/**/*", "./.p0-runs/**/*", "./.p1-data/**/*"],
  },
};
