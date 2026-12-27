// Test-only owner configuration, preloaded via `node --import=./test/setup-env.mjs`.
// The env var wins over owner-qq.txt (see src/owner.js), so every test run uses
// the same generic owner QQ regardless of the deployer's local owner-qq.txt.
// An explicitly provided QQ_SUPERVISOR_OWNER_QQ is respected.
process.env.QQ_SUPERVISOR_OWNER_QQ ??= '100001'