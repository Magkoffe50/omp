/**
 * Repository instructions for every agent, without adding files to the repositories.
 *
 * omp drops files named AGENTS.md from task subagents, and never loads the docs of a repository
 * other than the session's own. This extension fills both holes:
 *   - a subagent gets the docs of its working directory with its first prompt;
 *   - any agent, main included, gets the docs of another directory after the first tool call there.
 * Docs are looked up from the touched directory up to (excluding) home, one per directory, in omp's
 * own precedence order. Skipped: a directory omp already put into the system prompt and one already
 * looked at in this session. A text the agent already has (worktrees of one repository) is sent as
 * a reference. The user-level ~/.omp/agent/AGENTS.md is never delivered: it addresses the
 * orchestrator.
 *
 * Third-party text must not become instructions, so only paths inside a git checkout under home
 * count (package caches have none), and dependency or hidden home directories never do.
 *
 * Known gaps: `@path` imports stay literal; docs dropped by compaction are not re-sent; docs of
 * another repository may be sent once more after a session is resumed; directories reached by eval
 * code or by a bare path inside a bash command are not noticed; a glob delivers the docs above its
 * first wildcard, not those of the nested packages it matches.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

const HOME = homedir();
const DOC_NAMES = [".omp/AGENTS.md", ".claude/CLAUDE.md", ".agent/AGENTS.md", ".agents/AGENTS.md", "AGENTS.md", "CLAUDE.md"];
const USER_AGENT_DIR = join(HOME, ".omp/agent");
const PATH_TOOLS: Record<string, true> = {
	read: true,
	grep: true,
	glob: true,
	find: true,
	edit: true,
	write: true,
	ast_grep: true,
	ast_edit: true,
	lsp: true,
};
const EDIT_TARGET = /^@@:open (.+)$/gm;
/** `cd X`, `pushd X`, `git -C X`. */
const CD_TARGET = /(?:(?:^|&&|\|\||[;\n(])\s*(?:cd|pushd)|\bgit\s+-C)\s+(?:"([^"]+)"|'([^']+)'|([^\s"';&|)]+))/g;
const THIRD_PARTY = /(?:^|\/)(?:node_modules|vendor|third_party|site-packages|Pods)(?:\/|$)/;

interface AgentContext {
	cwd: string;
	agent?: { kind: "main" | "sub"; id: string };
	getSystemPrompt(): string | string[];
}

interface ToolResultEvent {
	toolName: string;
	input: Record<string, unknown>;
}

type ResetEvent = "session_start" | "session_switch" | "session_clear" | "session_branch" | "session_tree";

interface DocsApi {
	on(event: ResetEvent, handler: () => Promise<undefined>): void;
	on(
		event: "before_agent_start",
		handler: (
			event: { reason?: string },
			ctx: AgentContext,
		) => Promise<{ message: { customType: string; content: string; display: boolean; attribution: "agent" } } | undefined>,
	): void;
	on(event: "tool_result", handler: (event: ToolResultEvent, ctx: AgentContext) => Promise<{ additionalContext: string } | undefined>): void;
	logger?: { info?: (message: string, details?: Record<string, unknown>) => void };
}

const str = (value: unknown): string => (typeof value === "string" ? value : "");

/** Absolute form of a tool path, without its `:line` selector; `undefined` for URLs and internal URIs. */
export const localPath = (raw: string, cwd: string): string | undefined => {
	const path = raw.trim();
	if (path.length === 0 || path.startsWith("!") || /^[a-z][\w+.-]*:\/\//i.test(path)) return undefined;
	return resolve(cwd, path.replace(/^(?:~|\$HOME)(?=\/|$)/, HOME).replace(/:(?:raw|[-\d]).*$/, ""));
};

/** Local paths a tool call works on. */
export const touchedPaths = (toolName: string, input: Record<string, unknown>, cwd: string): string[] => {
	const raw: string[] = [];
	if (PATH_TOOLS[toolName]) {
		raw.push(...str(input.path).split(";"), str(input.file));
		if (Array.isArray(input.paths)) raw.push(...input.paths.map(str));
	}
	if (toolName === "edit") for (const match of str(input.input).matchAll(EDIT_TARGET)) raw.push(match[1]);
	if (toolName === "bash") {
		raw.push(str(input.cwd));
		for (const match of str(input.command).matchAll(CD_TARGET)) raw.push(match[1] ?? match[2] ?? match[3]);
	}
	return raw.map((path) => localPath(path, cwd)).filter((path) => path !== undefined);
};

/** Directories whose docs apply to `path`, outermost first; empty outside a git checkout under home. */
export const docDirs = (path: string): string[] => {
	const dirs: string[] = [];
	for (let dir = path; dir.startsWith(`${HOME}/`); dir = dirname(dir)) dirs.unshift(dir);
	return dirs.some((dir) => existsSync(join(dir, ".git"))) ? dirs : [];
};

const readDoc = (dir: string): { path: string; text: string } | undefined => {
	for (const name of DOC_NAMES) {
		const path = join(dir, name);
		if (!existsSync(path)) continue;
		const text = readFileSync(path, "utf8").trim();
		if (text.length > 0) return { path, text };
	}
	return undefined;
};

export default function agentDocs(pi: DocsApi): void {
	/** Directories already looked at in this session. */
	const seen = new Set<string>();
	/** Doc texts the agent already has → path they came from. */
	const texts = new Map<string, string>();
	const reset = async (): Promise<undefined> => {
		seen.clear();
		texts.clear();
		return undefined;
	};
	for (const event of ["session_start", "session_switch", "session_clear", "session_branch", "session_tree"] as const) pi.on(event, reset);

	/** Docs of the not yet seen directories above `paths`, as one block. */
	const deliver = (paths: string[], ctx: AgentContext): string | undefined => {
		const fresh = [...new Set(paths.flatMap(docDirs))].filter((dir) => !seen.has(dir));
		if (fresh.length === 0) return undefined;
		const prompt = [ctx.getSystemPrompt()].flat().join("\n");
		const files: string[] = [];
		for (const dir of fresh) {
			seen.add(dir);
			if (dir === USER_AGENT_DIR) continue;
			const doc = readDoc(dir);
			if (doc === undefined) continue;
			const known = texts.get(doc.text);
			if (known === undefined) texts.set(doc.text, doc.path);
			if (DOC_NAMES.some((name) => prompt.includes(`<file path="${join(dir, name)}">`))) continue;
			files.push(`<file path="${doc.path}">\n${known === undefined ? doc.text : `Same text as ${known}.`}\n</file>`);
			pi.logger?.info?.("agent-docs: delivered", { path: doc.path, agent: ctx.agent?.id });
		}
		if (files.length === 0) return undefined;
		return `<repo-rules>\nMUST follow each of these files when working under its directory. Your assignment wins on who runs lint, tests and other checks.\n${files.join("\n")}\n</repo-rules>`;
	};

	pi.on("before_agent_start", async (event, ctx) => {
		if (ctx.agent?.kind !== "sub") return undefined;
		const content = deliver([ctx.cwd], ctx);
		// A revived transcript already holds them.
		if (content === undefined || event.reason === "revive") return undefined;
		return { message: { customType: "agent-docs", content, display: false, attribution: "agent" } };
	});

	pi.on("tool_result", async (event, ctx) => {
		if (ctx.agent?.id === "advisor") return undefined;
		const paths = touchedPaths(event.toolName, event.input, ctx.cwd).filter((path) => {
			return !THIRD_PARTY.test(path) && !relative(HOME, path).startsWith(".");
		});
		if (paths.length === 0) return undefined;
		// The working directory first, so that another checkout of the same repository is sent as a reference.
		const additionalContext = deliver([ctx.cwd, ...paths], ctx);
		return additionalContext === undefined ? undefined : { additionalContext };
	});
}
