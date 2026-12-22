/**
 * Guard: 21st.dev code may only be fetched while the daily free quota lasts.
 *
 * Code is retrieved by `mcp__21st_find` with an `id` and by `mcp__21st_more` running
 * `get_component`, `get_site_section` or `get_library_item`. Before each such call the guard
 * asks the 21st server for the live quota via the free `get_usage` tool and blocks the call
 * unless `freeRetrievalsRemaining` covers it. Every other 21st call passes untouched.
 * Any failure (no key, network, unexpected payload) blocks: the guard fails closed.
 *
 * Site sections and library items use a separate "daily unlock" that `get_usage` does not
 * report, so they are checked against the component counter; that approximation can err either way.
 *
 * The quota is per account, so calls still in flight are reserved across the main session and
 * its subagents. Reservations are shared only within one process and thread: separate omp
 * instances and worker-thread subagents do not see each other's.
 *
 * The API key and URL are read from the `21st` entry of ~/.omp/agent/mcp.json, so the
 * secret lives in one place only. Error messages are fixed strings: block reasons reach the
 * model and the log, so they never quote the config file or the server.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const FIND_TOOL = "mcp__21st_find";
const MORE_TOOL = "mcp__21st_more";
const MCP_CONFIG = join(homedir(), ".omp", "agent", "mcp.json");
/** Outlives the usage check plus the 120 s `21st` timeout in mcp.json. */
const RESERVATION_TTL_MS = 150_000;
const USAGE_TIMEOUT_MS = 10_000;

interface ToolEvent {
	toolName: string;
	toolCallId: string;
	input: Record<string, unknown>;
}

interface GuardApi {
	on(event: "tool_call", handler: (event: ToolEvent) => Promise<{ block: true; reason: string } | undefined>): void;
	on(event: "tool_result", handler: (event: ToolEvent) => Promise<undefined>): void;
	logger?: { info?: (message: string, details?: Record<string, unknown>) => void };
}

export interface Usage {
	tier: string;
	freeRetrievalsPerDay: number | null;
	freeRetrievalsRemaining: number | null;
}

/** In-flight retrievals of every session sharing this module: call key -> reservation expiry. */
const reservations = new Map<string, number>();

/** Id targeted by a code retrieval (`""` when it names none), or `undefined` when the call is something else. */
export const componentCallId = (event: ToolEvent): string | undefined => {
	if (event.toolName === FIND_TOOL) return String(event.input.id ?? "") || undefined;
	if (event.toolName !== MORE_TOOL) return undefined;
	// The server trims the name before dispatching, so a padded one still retrieves.
	const tool = String(event.input.tool ?? "").trim();
	if (tool !== "get_component" && tool !== "get_site_section" && tool !== "get_library_item") return undefined;
	const args = event.input.arguments as { id?: unknown } | null | undefined;
	return String(args?.id ?? "");
};

/** Block reason, or `undefined` when one more free retrieval is available beyond `reservedElsewhere`. */
export const denyReason = (usage: Usage, reservedElsewhere: number): string | undefined => {
	const remaining = usage.freeRetrievalsRemaining;
	if (typeof remaining !== "number") {
		return "21st: quota unknown (no freeRetrievalsRemaining in get_usage); refusing to risk a paid retrieval.";
	}
	if (remaining - reservedElsewhere > 0) return undefined;
	const perDay = typeof usage.freeRetrievalsPerDay === "number" ? usage.freeRetrievalsPerDay : "?";
	return (
		`21st: free code retrievals exhausted (${remaining}/${perDay} left today, ${reservedElsewhere} in flight). ` +
		"Paid retrievals are disabled by the user, so `find` with `id` and `more` with `get_component`/`get_site_section`/`get_library_item` are blocked. " +
		"Use the free tools (`find` search without `id`, `show`) for reference and build the component yourself, or wait for the daily reset."
	);
};

const readServer = (): { url: string; headers: Record<string, string> } => {
	let config: { mcpServers?: Record<string, { url?: string; headers?: Record<string, string> }> } | null;
	try {
		config = JSON.parse(readFileSync(MCP_CONFIG, "utf8"));
	} catch {
		throw new Error(`${MCP_CONFIG} is unreadable or not valid JSON`);
	}
	const server = config?.mcpServers?.["21st"];
	if (!server?.url || !server.headers?.["x-api-key"]) throw new Error(`no 21st url/x-api-key in ${MCP_CONFIG}`);
	if (!/^https:/i.test(server.url)) throw new Error(`21st url in ${MCP_CONFIG} is not https`);
	return { url: server.url, headers: server.headers };
};

export const fetchUsage = async (): Promise<Usage> => {
	const { url, headers } = readServer();
	let response: Response;
	try {
		response = await fetch(url, {
			method: "POST",
			headers: { ...headers, "content-type": "application/json", accept: "application/json, text/event-stream" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_usage", arguments: {} } }),
			// A followed redirect would carry x-api-key to another host.
			redirect: "error",
			signal: AbortSignal.timeout(USAGE_TIMEOUT_MS),
		});
	} catch {
		throw new Error("get_usage request failed");
	}
	if (!response.ok) throw new Error(`get_usage HTTP ${response.status}`);
	let body: { result?: { structuredContent?: Usage } } | null;
	try {
		body = await response.json();
	} catch {
		throw new Error("get_usage returned an unreadable body");
	}
	const usage = body?.result?.structuredContent;
	if (!usage) throw new Error("get_usage returned no usage");
	return usage;
};

export default function twentyFirstFreeOnly(pi: GuardApi, getUsage: () => Promise<Usage> = fetchUsage): void {
	/** Providers may repeat a tool call id in another session, so keys are scoped to this one. */
	const session = crypto.randomUUID();
	const callKey = (event: ToolEvent): string => `${session}:${event.toolCallId}`;

	pi.on("tool_call", async (event) => {
		const id = componentCallId(event);
		if (id === undefined) return undefined;

		const now = Date.now();
		for (const [key, expires] of reservations) if (expires <= now) reservations.delete(key);
		// Count and reserve before the first await, so an overlapping call sees this one.
		const reservedElsewhere = reservations.size;
		const key = callKey(event);
		reservations.set(key, now + RESERVATION_TTL_MS);

		let reason: string | undefined;
		try {
			reason = denyReason(await getUsage(), reservedElsewhere);
		} catch (error) {
			reason = `21st: could not verify free quota (${error instanceof Error ? error.message : String(error)}); blocked to avoid a paid retrieval.`;
		}
		if (!reason) return undefined;
		reservations.delete(key);
		pi.logger?.info?.("21st guard blocked a code retrieval", { tool: event.toolName, id, reason });
		return { block: true, reason };
	});

	pi.on("tool_result", async (event) => {
		reservations.delete(callKey(event));
		return undefined;
	});
}
