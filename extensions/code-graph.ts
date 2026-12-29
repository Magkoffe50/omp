/**
 * Keeps graphify code graphs current and tells every subagent to use them.
 *
 * - When an agent starts in a repository that has a graph, `graphify-refresh.sh` runs in the
 *   background; it decides whether the graph is stale and exits at once when it is not. Git hooks do
 *   not cover linked worktrees and are cut short by old husky scripts. Repositories without a graph
 *   are left alone.
 * - A subagent gets a hint with its first prompt. The main session has the rule in AGENTS.md, which
 *   subagents do not see.
 *
 * Do not replace searches with graph answers automatically: measured on 2026-12-29, blocking a
 * symbol grep and answering from the graph made one-step questions 17% slower with 17% more input
 * tokens. The hint alone was followed in 8 of 8 runs and saved 10% time on two-step questions.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const HOME = homedir();
const REFRESH_SCRIPT = join(HOME, ".omp/extensions/graphify-refresh.sh");
/** Pause after a failed refresh, so a repository graphify cannot index is not retried on every start. */
const RETRY_AFTER_MS = 10 * 60_000;

const hint = (root: string): string =>
	`This repository has a code graph; run its commands from ${root}. For impact and indirect users start with ` +
	'`graphify affected "<symbol>" --depth 2`, for how A reaches B `graphify path "A" "B"`. For direct uses of one ' +
	"name or exact text, grep is as good. Without bash use the tools `mcp__graphify_get_neighbors` (repeat it on the " +
	`results for indirect users) and \`mcp__graphify_shortest_path\` with project_path "${root}". ` +
	"The graph can lag uncommitted edits: check those with grep. In TypeScript `lsp` gives exact references and renames, " +
	"but do not confirm a clean file with `lsp diagnostics`: it waits 10 s and answers \"no diagnostics report yet\". " +
	"Type checks are the repository's own command.";

interface GraphApi {
	on(event: "session_start", handler: () => Promise<undefined>): void;
	on(
		event: "before_agent_start",
		handler: (
			event: { reason?: string },
			ctx: { cwd: string; agent?: { kind: "main" | "sub" } },
		) => Promise<{ message: { customType: string; content: string; display: boolean; attribution: "agent" } } | undefined>,
	): void;
}

/** Repository → time before which no refresh starts; shared by all sessions of this process. */
const blockedUntil = new Map<string, number>();

/** Nearest checkout at or above `dir`, if it has a graph. */
const graphRoot = (dir: string): string | undefined => {
	for (let at = dir; at.startsWith(`${HOME}/`); at = dirname(at)) {
		if (existsSync(join(at, ".git"))) return existsSync(join(at, "graphify-out/graph.json")) ? at : undefined;
	}
	return undefined;
};

const refresh = (root: string): void => {
	if ((blockedUntil.get(root) ?? 0) > Date.now()) return;
	blockedUntil.set(root, Number.POSITIVE_INFINITY);
	const release = (code: number | null): void => {
		blockedUntil.set(root, code === 0 ? 0 : Date.now() + RETRY_AFTER_MS);
	};
	const child = spawn("bash", [REFRESH_SCRIPT, root], { detached: true, stdio: "ignore" });
	child.on("exit", release);
	child.on("error", () => release(null));
	child.unref();
};

export default function codeGraph(pi: GraphApi): void {
	let hinted = false;
	pi.on("session_start", async () => {
		hinted = false;
		return undefined;
	});

	pi.on("before_agent_start", async (event, ctx) => {
		const root = graphRoot(ctx.cwd);
		if (root === undefined) return undefined;
		refresh(root);
		if (ctx.agent?.kind !== "sub" || hinted || event.reason === "revive") return undefined;
		hinted = true;
		return { message: { customType: "code-graph", content: hint(root), display: false, attribution: "agent" } };
	});
}
