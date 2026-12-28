import { createHash } from "node:crypto";
import type { AccountUsage, AgentBackupModelChoice, AgentProviderStatus, AgentSummary } from "@openbot/contracts/ipc";
import type { McpTaskGrant } from "./mcp-task-access";

export const pilotActions = [
  "pilot_models",
  "pilot_threads_read",
  "pilot_threads_control",
  "pilot_provider_usage",
] as const;
export const pilotProviders = ["codex", "claude", "antigravity"] as const;
const hash = (parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
export const pilotReadResource = (agentId: string, taskId: string) => `pilot-read:${hash([agentId, taskId])}`;
export const pilotControlResource = (agentId: string, taskId: string) => `pilot-control:${hash([agentId, taskId])}`;
export const pilotAccountResource = (provider: string, accountId: string) =>
  `pilot-account:${hash([provider, accountId])}`;
export const pilotModelResource = (model: AgentBackupModelChoice) =>
  `pilot-model:${hash([model.provider, model.model, model.providerAccountId ?? "", model.reasoningEffort ?? ""])}`;
export const pilotGrant = (grant: McpTaskGrant) => pilotActions.some((action) => grant.actions.includes(action));
export const pilotScopeAllowed = (grant: McpTaskGrant, action: (typeof pilotActions)[number], resource: string) =>
  !grant.peerHostId && !grant.allAgents && grant.actions.includes(action) && grant.resourceIds.includes(resource);
export const pilotModelAllowed = (grant: McpTaskGrant, model: AgentBackupModelChoice) =>
  pilotProviders.some((provider) => provider === model.provider) &&
  !!model.providerAccountId &&
  !!model.reasoningEffort &&
  pilotScopeAllowed(grant, "pilot_models", pilotModelResource(model));
export const pilotAgentSafe = (agent: AgentSummary) =>
  !agent.fastMode &&
  !agent.ultrafast &&
  !agent.backupModels?.automatic &&
  !agent.pendingRuntime &&
  !agent.usageLimitReturn;
export const pilotAccountSafe = (statuses: AgentProviderStatus[], provider: string, accountId: string) => {
  const status = statuses.find((row) => row.id === provider);
  return (
    !!status &&
    status.state === "available" &&
    !status.off &&
    !status.apiKeyInUse &&
    !status.accountPool &&
    !!status.accounts?.some(
      (account) => account.id === accountId && account.state === "connected" && !account.usesApiKey,
    )
  );
};
export function pilotQuotaSafe(usage: AccountUsage, provider: string, accountId: string) {
  const limits = usage.limits.filter((row) => row.id === provider && (row.accountId ?? "default") === accountId);
  if (limits.length !== 1) return false;
  const row = limits[0];
  if (!row) return false;
  if (
    row.readFailed ||
    row.creditsAvailable === true ||
    row.money?.length ||
    (provider === "codex" && row.creditsAvailable !== false)
  )
    return false;
  const windows = [
    row.primary,
    row.secondary,
    row.tertiary,
    ...(row.groups ?? []).flatMap((g) => [g.primary, g.secondary]),
    ...(row.modelWindows ?? []).flatMap((g) => [g.primary, g.secondary]),
  ].filter((w) => !!w);
  return (
    windows.length > 0 &&
    windows.every((w) => Number.isFinite(w.usedPercent) && w.usedPercent >= 0 && w.usedPercent < 94)
  );
}
