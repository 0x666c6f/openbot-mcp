import assert from "node:assert/strict";
import {
  pilotAccountResource,
  pilotActions,
  pilotControlResource,
  pilotGrant,
  pilotModelAllowed,
  pilotModelResource,
  pilotQuotaSafe,
  pilotReadResource,
} from "../src/backend/agent/mcp-pilot-policy";
import { grantSchema, mcpActions } from "../src/backend/agent/mcp-task-access";

const model = {
  provider: "codex" as const,
  model: "gpt-6-luna",
  providerAccountId: "default",
  reasoningEffort: "high" as const,
};
const legacy = grantSchema.parse({ name: "legacy", agentIds: ["agent"], expiresAt: null });
assert.equal(pilotGrant(legacy), false);
assert.ok(pilotActions.every((action) => !mcpActions.some((old) => String(old) === String(action))));
const grant = grantSchema.parse({ ...legacy, actions: ["pilot_models"], resourceIds: [pilotModelResource(model)] });
assert.equal(pilotModelAllowed(grant, model), true);
assert.equal(pilotModelAllowed(grant, { ...model, providerAccountId: undefined }), false);
assert.equal(pilotModelAllowed(grant, { ...model, providerAccountId: "a0000000000000000" }), false);
assert.equal(pilotModelAllowed(grant, { ...model, reasoningEffort: "xhigh" }), false);
assert.equal(pilotModelAllowed(grant, { ...model, provider: "claude" }), false);
assert.equal(pilotModelAllowed({ ...grant, allAgents: true }, model), false);
assert.equal(pilotModelAllowed({ ...grant, peerHostId: "peer" }, model), false);
const row = {
  id: "codex",
  accountId: "default",
  primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: null },
  secondary: null,
  creditsAvailable: false,
};
assert.equal(pilotQuotaSafe({ limits: [row] }, "codex", "default"), true);
assert.equal(
  pilotQuotaSafe({ limits: [{ ...row, primary: { ...row.primary, usedPercent: 94 } }] }, "codex", "default"),
  false,
);
assert.equal(pilotQuotaSafe({ limits: [{ ...row, creditsAvailable: true }] }, "codex", "default"), false);
assert.equal(pilotQuotaSafe({ limits: [{ ...row, creditsAvailable: undefined }] }, "codex", "default"), false);
assert.equal(pilotQuotaSafe({ limits: [{ ...row, readFailed: true }] }, "codex", "default"), false);
assert.equal(pilotQuotaSafe({ limits: [{ ...row, primary: null }] }, "codex", "default"), false);
assert.equal(pilotQuotaSafe({ limits: [{ ...row, accountId: "a0000000000000000" }] }, "codex", "default"), false);
assert.equal(
  pilotQuotaSafe(
    { limits: [{ ...row, money: [{ kind: "balance", amount: 0, currency: "USD" }] }] },
    "codex",
    "default",
  ),
  false,
);
assert.equal(pilotQuotaSafe({ limits: [row, row] }, "codex", "default"), false);
assert.equal(
  new Set([
    pilotReadResource("a", "b"),
    pilotControlResource("a", "b"),
    pilotReadResource("b", "a"),
    pilotAccountResource("a", "b"),
  ]).size,
  4,
);
process.stdout.write("19 pilot policy assertions passed.\n");
