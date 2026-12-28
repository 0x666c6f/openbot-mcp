import { AGENT_REASONING_EFFORTS, type AgentBackupModelChoice, type AgentTask } from "@openbot/contracts/ipc";
import { redactText } from "@openbot/logging";
import { Effect, Result } from "effect";
import { z } from "zod";
import {
  pilotAccountResource,
  pilotAccountSafe,
  pilotAgentSafe,
  pilotControlResource,
  pilotModelAllowed,
  pilotModelResource,
  pilotProviders,
  pilotQuotaSafe,
  pilotReadResource,
  pilotScopeAllowed,
} from "../backend/agent/mcp-pilot-policy";
import { isMcpTaskSender, mcpEligible, permitsMcpTasks } from "../backend/agent/mcp-task-access";
import type { AgentService } from "../backend/agent-service";
import type { MailboxStore } from "../backend/mailbox-store";
import { mcpFailure, mcpSync } from "../backend/mcp-effects";
import type { McpActionContext } from "./openbot-mcp-tools";

const id = z.string().min(1).max(160);
export const pilotModelSchema = z.strictObject({
  provider: z.enum(pilotProviders),
  model: id,
  providerAccountId: z.string().regex(/^(?:default|a[0-9a-f]{16})$/u),
  reasoningEffort: z.enum(AGENT_REASONING_EFFORTS),
});
export type PilotHost = {
  agents: Pick<
    AgentService,
    | "listAgents"
    | "isDeletingAgent"
    | "listTasks"
    | "mcpPilotTask"
    | "readTask"
    | "agentModels"
    | "getStatus"
    | "mcpPilotUsage"
    | "setTaskModel"
    | "taskWaitsForPerson"
    | "stopTask"
    | "closeTask"
    | "reopenTask"
  >;
  mailbox: Pick<MailboxStore, "taskHasSender">;
};
const ordinary = (task: AgentTask) => task.origin === "user" && !task.branch && !task.routineId && !task.liveMeeting;
const native = (host: PilotHost, task: AgentTask, sender?: string) =>
  ordinary(task) && !host.mailbox.taskHasSender(task.id, (id) => isMcpTaskSender(id) && id !== sender);
const pilotAgentAllowed = (host: PilotHost, ctx: McpActionContext, agentId: string) =>
  !host.agents.isDeletingAgent(agentId) &&
  host.agents.listAgents().some((a) => a.id === agentId && permitsMcpTasks(ctx.grant, a));
export function safeTask(host: PilotHost, ctx: McpActionContext, agentId: string, taskId: string, control: boolean) {
  const action = control ? "pilot_threads_control" : "pilot_threads_read";
  const resource = (control ? pilotControlResource : pilotReadResource)(agentId, taskId);
  if (!pilotScopeAllowed(ctx.grant, action, resource) || !pilotAgentAllowed(host, ctx, agentId))
    throw mcpFailure("not_found");
  const task = host.agents.mcpPilotTask(agentId, taskId);
  if (!task || task.agentId !== agentId || task.id !== taskId || !native(host, task, ctx.sender.id))
    throw mcpFailure("not_found");
  return task;
}
const row = (task: AgentTask) => ({
  id: task.id,
  agentId: task.agentId,
  title: redactText(task.title),
  state: task.state,
  outcome: task.outcome,
  activeTurnId: task.activeTurnId,
  updatedAt: task.updatedAt,
  closedAt: task.closedAt,
  queuedMessages: task.queuedMessages.length,
  model: task.model ?? null,
});
function models(host: PilotHost) {
  return (host.agents.getStatus().providers ?? []).flatMap((status) =>
    pilotProviders.some((provider) => provider === status.id)
      ? (status.accounts ?? []).flatMap((account) =>
          pilotAccountSafe([status], status.id, account.id)
            ? host.agents.agentModels({ provider: status.id, providerAccountId: account.id }).flatMap((model) =>
                model.provider === status.id
                  ? model.supportedReasoningEfforts.map((reasoningEffort) => ({
                      provider: status.id,
                      model: model.id,
                      providerAccountId: account.id,
                      reasoningEffort,
                    }))
                  : [],
              )
            : [],
        )
      : [],
  );
}
export function pilotResources(host: PilotHost) {
  const tasks = host.agents
    .listAgents()
    .filter((a) => mcpEligible(a) && !host.agents.isDeletingAgent(a.id))
    .flatMap((agent) =>
      host.agents
        .listTasks(agent.id)
        .tasks.filter((task) => native(host, task))
        .flatMap((task) => [
          {
            id: pilotReadResource(agent.id, task.id),
            name: redactText(`${agent.name} · ${task.title}`),
            action: "pilot_threads_read",
          },
          {
            id: pilotControlResource(agent.id, task.id),
            name: redactText(`${agent.name} · ${task.title}`),
            action: "pilot_threads_control",
          },
        ]),
    );
  const accounts = (host.agents.getStatus().providers ?? []).flatMap((status) =>
    (status.accounts ?? [])
      .filter(
        (account) =>
          pilotProviders.some((provider) => provider === status.id) &&
          pilotAccountSafe([status], status.id, account.id),
      )
      .map((account) => ({
        id: pilotAccountResource(status.id, account.id),
        name: `${status.id} · ${account.id}`,
        action: "pilot_provider_usage",
      })),
  );
  return [
    ...tasks,
    ...accounts,
    ...models(host).map((model) => ({
      id: pilotModelResource(model),
      name: Object.values(model).join(" · "),
      action: "pilot_models",
    })),
  ].slice(0, 1000);
}
export function authorizePilotModel(
  host: PilotHost,
  ctx: McpActionContext,
  agentId: string,
  model: AgentBackupModelChoice,
) {
  return Effect.gen(function* () {
    const agent = host.agents.listAgents().find((a) => a.id === agentId);
    if (
      !agent ||
      !pilotAgentAllowed(host, ctx, agentId) ||
      !pilotAgentSafe(agent) ||
      !pilotModelAllowed(ctx.grant, model) ||
      !models(host).some((m) => pilotModelResource(m) === pilotModelResource(model))
    )
      return yield* mcpFailure("unavailable");
    const usage = yield* host.agents.mcpPilotUsage(model);
    if (!model.providerAccountId || !pilotQuotaSafe(usage, model.provider, model.providerAccountId))
      return yield* mcpFailure("unavailable");
  });
}
export function registerMcpPilot(host: PilotHost, ctx: McpActionContext) {
  const { register, grant } = ctx;
  register(
    "pilot_threads_read",
    "list_native_tasks",
    "List explicitly shared native user tasks.",
    { agentId: id },
    false,
    ({ agentId }) =>
      mcpSync(() => {
        if (!pilotAgentAllowed(host, ctx, agentId)) throw mcpFailure("not_found");
        return {
          tasks: host.agents
            .listTasks(agentId)
            .tasks.filter(
              (task) =>
                task.agentId === agentId &&
                native(host, task, ctx.sender.id) &&
                pilotScopeAllowed(grant, "pilot_threads_read", pilotReadResource(agentId, task.id)),
            )
            .map(row),
        };
      }),
  );
  register(
    "pilot_threads_read",
    "read_native_task",
    "Read completed user and final assistant text only from a shared native task.",
    { agentId: id, taskId: id, cursor: id.optional() },
    false,
    ({ agentId, taskId, cursor }) =>
      mcpSync(() => {
        safeTask(host, ctx, agentId, taskId, false);
        const messages = host.agents
          .readTask(agentId, taskId)
          .messages.filter(
            (m) =>
              m.status === "completed" &&
              (m.author === "user" ||
                (m.author === "assistant" && ["final_answer", "agentMessage"].includes(m.itemType ?? ""))) &&
              !m.questionPrompt &&
              !m.nearPayment &&
              !m.uiBlock &&
              !m.trace,
          );
        const end = cursor ? messages.findIndex((m) => m.id === cursor) : messages.length;
        if (end < 0) throw mcpFailure("not_found");
        const page = messages.slice(Math.max(0, end - 25), end);
        return {
          messages: page.map((m) => ({
            id: m.id,
            author: m.author,
            text: redactText(m.text).slice(0, 8000),
            createdAt: m.createdAt,
          })),
          cursor: end > 25 ? (page[0]?.id ?? null) : null,
        };
      }),
  );
  const target = { agentId: id, taskId: id, expectedUpdatedAt: z.iso.datetime() };
  register(
    "pilot_threads_control",
    "control_native_task",
    "Stop, close or reopen a shared native user task. Requires fresh updatedAt.",
    { ...target, operation: z.enum(["stop", "close", "reopen"]) },
    true,
    ({ agentId, taskId, expectedUpdatedAt, operation }) =>
      Effect.gen(function* () {
        const task = yield* mcpSync(() => safeTask(host, ctx, agentId, taskId, true));
        if (task.updatedAt !== expectedUpdatedAt || host.agents.taskWaitsForPerson(agentId, taskId))
          return yield* mcpFailure("workflow_changed");
        if (operation === "stop") yield* host.agents.stopTask({ agentId, taskId });
        else if (operation === "close") yield* host.agents.closeTask({ agentId, taskId });
        else yield* mcpSync(() => host.agents.reopenTask({ agentId, taskId }));
        return { applied: true };
      }),
  );
  register(
    "pilot_models",
    "list_pilot_models",
    "List only explicitly allowed model/account/effort choices.",
    {},
    false,
    () => mcpSync(() => ({ models: models(host).filter((model) => pilotModelAllowed(grant, model)) })),
  );
  register(
    "pilot_threads_control",
    "set_native_task_model",
    "Set an exact allowed subscription model on an idle shared task.",
    { ...target, model: pilotModelSchema },
    true,
    ({ agentId, taskId, expectedUpdatedAt, model }) =>
      Effect.gen(function* () {
        const check = () => {
          const task = safeTask(host, ctx, agentId, taskId, true);
          if (
            task.updatedAt !== expectedUpdatedAt ||
            task.activeTurnId ||
            task.queuedMessages.length ||
            host.agents.taskWaitsForPerson(agentId, taskId)
          )
            throw mcpFailure("workflow_changed");
        };
        yield* mcpSync(check);
        yield* authorizePilotModel(host, ctx, agentId, model);
        yield* mcpSync(check);
        yield* mcpSync(() => host.agents.setTaskModel({ agentId, taskId, model }));
        return { applied: true };
      }),
  );
  register(
    "pilot_provider_usage",
    "get_provider_account_usage",
    "Read quota windows for an explicitly allowed subscription account.",
    { provider: z.enum(pilotProviders), accountId: z.string().regex(/^(?:default|a[0-9a-f]{16})$/u) },
    false,
    ({ provider, accountId }) =>
      Effect.gen(function* () {
        if (
          !pilotScopeAllowed(grant, "pilot_provider_usage", pilotAccountResource(provider, accountId)) ||
          !pilotAccountSafe(host.agents.getStatus().providers ?? [], provider, accountId)
        )
          return yield* mcpFailure("not_found");
        const model = models(host).find((m) => m.provider === provider && m.providerAccountId === accountId);
        if (!model) return { eligible: false, status: "unknown", limits: [] };
        const read = yield* Effect.result(host.agents.mcpPilotUsage(model));
        if (Result.isFailure(read)) return { eligible: false, status: "unknown", limits: [] };
        if (!pilotAccountSafe(host.agents.getStatus().providers ?? [], provider, accountId))
          return { eligible: false, status: "unknown", limits: [] };
        const usage = read.success;
        const matching = usage.limits.filter((r) => r.id === provider && (r.accountId ?? "default") === accountId);
        const eligible = pilotQuotaSafe(usage, provider, accountId);
        const projectWindow = (w: import("@openbot/contracts/ipc").AccountUsageWindow | null | undefined) =>
          w && Number.isFinite(w.usedPercent) && w.usedPercent >= 0
            ? {
                usedPercent: w.usedPercent,
                windowDurationMins: w.windowDurationMins,
                resetsAt: w.resetsAt,
              }
            : null;
        const projectGroups = (groups: import("@openbot/contracts/ipc").AccountUsageGroup[] | undefined) =>
          groups?.map((g) => ({
            name: redactText(g.name),
            models: g.models.map((model) => redactText(model)),
            primary: projectWindow(g.primary),
            secondary: projectWindow(g.secondary),
          }));
        const limits =
          matching.length === 1 && !matching[0]?.readFailed
            ? matching.map((r) => ({
                primary: projectWindow(r.primary),
                secondary: projectWindow(r.secondary),
                tertiary: projectWindow(r.tertiary),
                creditsAvailable: r.creditsAvailable,
                groups: projectGroups(r.groups),
                modelWindows: projectGroups(r.modelWindows),
              }))
            : [];
        const status = eligible
          ? "eligible"
          : limits.length &&
              limits.some(
                (r) =>
                  r.primary ||
                  r.secondary ||
                  r.tertiary ||
                  r.groups?.some((g) => g.primary || g.secondary) ||
                  r.modelWindows?.some((g) => g.primary || g.secondary),
              )
            ? "blocked"
            : "unknown";
        return { eligible, status, limits };
      }),
  );
}
