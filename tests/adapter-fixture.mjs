// Each node:test file runs in a disposable process. Start with the shipped client defaults even
// if the developer's shell is configured for a smaller tool set or a different shared bridge.
for(const key of ["DSH_BRIDGE_PROFILE","DSH_BRIDGE_FULL_STATUS","DSH_BRIDGE_URL","DSH_BRIDGE_TOKEN"])
  delete process.env[key];
