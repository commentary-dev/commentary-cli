import { CommentaryApiClient, type ApiClientOptions } from "./api-client.js";
import { CliError, ExitCode } from "./errors.js";

type Workspace = { id: string; name?: string };
type LoginInput = {
  baseUrl: string;
  token: string;
  reportedScope?: string | undefined;
  requestedScopes: string[];
  workspaceId?: string | undefined;
  agent?: string | undefined;
  fetchImpl?: ApiClientOptions["fetchImpl"];
};

function assertRequestedScopes(
  granted: readonly string[],
  requested: readonly string[],
  label: string,
) {
  const missing = requested.filter((scope) => !granted.includes(scope));
  if (missing.length) {
    throw new CliError(
      `${label} is missing requested permissions: ${missing.join(", ")}. Re-run login and confirm these permissions.`,
      ExitCode.Auth,
      { code: "login_scope_missing" },
    );
  }
}

export async function verifyLoginAccess(input: LoginInput) {
  // OAuth may omit scope when the granted scope exactly matches the request.
  const grantedScopes =
    input.reportedScope === undefined
      ? input.requestedScopes
      : input.reportedScope.split(/\s+/u).filter(Boolean);
  assertRequestedScopes(grantedScopes, input.requestedScopes, "The connection");
  const config = { baseUrl: input.baseUrl, token: input.token, fetchImpl: input.fetchImpl };
  const client = new CommentaryApiClient(config);
  let warning: string | undefined;
  const discovery = await client.listAllConnectionAgents().catch((error) => {
    if (input.agent) throw error;
    warning =
      "The server did not provide Agent discovery. Check the connection before using a named Agent.";
    return {
      agents: [] as Awaited<ReturnType<CommentaryApiClient["listAllConnectionAgents"]>>["agents"],
    };
  });
  const agents = discovery.agents;
  const matched = input.agent
    ? agents.filter(
        (agent) =>
          (agent.id === input.agent || agent.name?.toLowerCase() === input.agent?.toLowerCase()) &&
          (!input.workspaceId || !agent.workspaceId || agent.workspaceId === input.workspaceId),
      )
    : [];
  if (input.agent && matched.length !== 1) {
    throw new CliError(
      `Requested Agent "${input.agent}" is not available on this connection${input.workspaceId ? ` in workspace ${input.workspaceId}` : ""}. Re-run login and choose that Agent.`,
      ExitCode.Auth,
      { code: "login_agent_unavailable" },
    );
  }
  const selected = matched[0];
  if (selected)
    assertRequestedScopes(
      selected.scopes,
      input.requestedScopes,
      `Agent "${selected.name ?? selected.id}"`,
    );
  const workspaceClient = new CommentaryApiClient({
    ...config,
    actingAgentId: selected?.id,
    workspaceId: input.workspaceId,
  });
  let workspaces: Workspace[] = [];
  if (input.workspaceId) {
    try {
      const result = await workspaceClient.agentOperation<{ data: Workspace }>("workspaceGet", {
        params: { workspaceId: input.workspaceId },
      });
      if (result.body.data?.id !== input.workspaceId)
        throw new Error("Workspace response did not match the requested workspace.");
      workspaces = [result.body.data];
    } catch (error) {
      const detail = error instanceof Error ? ` ${error.message}` : "";
      throw new CliError(
        `Requested workspace "${input.workspaceId}" could not be verified with this connection.${detail}`,
        ExitCode.Auth,
        { code: "login_workspace_unavailable" },
      );
    }
  } else if ((selected?.scopes ?? grantedScopes).includes("commentary.workspaces.read")) {
    try {
      const result = await workspaceClient.agentOperation<{ data: { items: Workspace[] } }>(
        "workspaceList",
      );
      workspaces = result.body.data?.items ?? [];
    } catch {
      warning =
        "Workspace discovery requires a selected, authorized Agent or workspace permission.";
    }
  }
  return { grantedScopes, agents, workspaces, warning };
}
