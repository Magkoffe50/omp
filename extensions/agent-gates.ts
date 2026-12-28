/**
 * Gates: make the agent follow the review rule. This is a compliance nudge for a cooperating
 * model, not a sandbox: it matches what the model asks the tools to run and can be evaded by a
 * determined one (variable tricks, scripts that push internally).
 *
 * 1. Push gate (blocking). Publishing needs one finished `critic` review; commits are free. A review
 *    covers one publication of every repo: until a repo is pushed anything in it may be pushed
 *    (fixing critic findings needs no second review), afterwards only the HEAD that was pushed
 *    (retries, other remotes). New work there, however HEAD moved, needs another critic, which
 *    unlocks every repo again.
 *    A review counts when a `task` item with `agent: "critic"` spawned from this session finishes with
 *    status `completed` (host `task:subagent:lifecycle` bus event matched to a `task`/`eval` tool-call
 *    id of this session, never the model's claims). It is not bound to a diff.
 *    A call's operations are walked in order, assuming each succeeds: in a repo already pushed,
 *    `git push && git commit` passes and `git commit && git push` is blocked. A push from a directory
 *    that cannot be resolved to a repo passes only while nothing was pushed since the review.
 *    A push is recorded in `tool_result` when the call succeeded and a remote-tracking ref contains
 *    the commit, so a rejected `git push | tail` leaves the repo open for a retry.
 *    Recognized operations:
 *    - `bash` whose command chain runs `git commit`, `git push` or a git alias expanding to them
 *      (aliases are read from `git config` at load). Quoted text and heredoc bodies are ignored,
 *      `sh|bash|zsh -c "<inner>"` bodies are scanned, wrappers (`timeout N`, `sudo`, `xargs`, `if`,
 *      `!`, `{`, env assignments, `/path/to/git`) are allowed before `git`; `commit-tree` and
 *      `push --dry-run`/`-n` are not counted.
 *    - the jts script's `task.sh mr` (also as `$S mr`), which pushes from inside: a push unless it
 *      has `--dry-run`.
 *    - `eval` whose code passes such a command to a shell runner (`sh\`…\``, `$\`…\``,
 *      `subprocess.*`, `os.system`, `Bun.spawn`, `exec*`/`spawn*`, `tool.bash`), uses an argv
 *      array `["git", "commit"]`, or lands a draft from the `commit` namespace: `commit.commit(…)`
 *      or `<v>.commit(…)` / `<v>["commit"](…)` where `<v>` was assigned from `commit.draft(` in
 *      this or any earlier eval call of the session. `commit.draft()` alone is a preview.
 *    A blocked call gets a reason telling the agent to run `critic`. No dialog is shown and the
 *    agent is never told to ask the user.
 *    User waiver: the latest user-authored message of the session — a `message` entry with
 *    `role: "user"` and `attribution: "user"` in `ctx.sessionManager.getBranch()`, written by the
 *    host (task prompts, peer/IRC and steering text relayed from agents carry
 *    `attribution: "agent"`; `before_agent_start` is not used because its `prompt` has no
 *    attribution and fires for those too) — containing a skip phrase (`SKIP_REVIEW`: «без ревью»,
 *    «без critic», "no review", "skip review", …) allows every push until the next user message.
 *    It is consulted only when the review does not already allow the push, and is not a review.
 *    Subagents neither commit nor push: both are blocked there. An internal error blocks a call that
 *    may push (fail-closed) and lets any other call through.
 * 2. Reminder (non-blocking `additionalContext`, main session only, once per session): a second
 *    `read`/`grep` under `node_modules/` before a `researcher` subagent ran this session (one
 *    exact lookup is fine). Errors here are swallowed (fail-open).
 * All state is per session and reset on session start/switch/clear/branch/tree.
 * Known gaps: `pushd`, `GIT_DIR`/`--git-dir`/`--work-tree` are treated as the surrounding directory;
 * a push of a ref other than HEAD is judged and recorded by HEAD. A push is not recorded, so the repo
 * stays open, when it lands after its call returned (background job), updates no remote-tracking ref
 * (push to a bare URL), sits in a call that failed later, or HEAD moves right after it other than by
 * a recognized commit in the same call. Parallel calls are judged independently; HEAD moved by a
 * merge or script earlier in the same call is not seen. The waiver trusts the host's attribution: an
 * extension calling `pi.sendUserMessage` without `attribution: "agent"` counts as the user; a skip
 * phrase is matched literally, so a negated one («не без ревью») also waives.
 */
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";

export const CRITIC_AGENT = "critic";
export const RESEARCHER_AGENT = "researcher";

/** User wording that waives the review: Russian «без ревью/critic/критика», English no/skip/without review/critic. */
export const SKIP_REVIEW = /без\s+(?:ревью|critic|критик\w*)|\b(?:no|skip|without)\s+(?:the\s+|a\s+)?(?:review|critic)\b/iu;

export type GitVerb = "commit" | "push";

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const HEREDOC = /<<-?\s*(["']?)(\w+)\1([^\n]*)\n[\s\S]*?\n\t*\2(?=\n|$)/g;
/** An escaped character, or a quoted string with the `sh -c ` in front of it when it is a shell script. */
const QUOTED = /\\.|((?<![\w.-])(?:ba|z|da)?sh\s+(?:-[^\s"']+\s+)*-[A-Za-z]*c\s+)?(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/g;
/** Quoted text that means the same without its quotes: a verb, `$S`, a path. */
const PLAIN_WORD = /^[\w@%+=:,./${}-]+$/;
const SEGMENT_SPLIT = /\s*(?:\|\||&&|;|\||&|\n|\$\(|\(|`)\s*/;
const COMMAND_PREFIX =
	/^(?:(?:\w+=\S*|sudo|command|exec|env|nohup|time|nice|xargs|if|then|else|elif|do|while|until|!|\{|timeout(?:\s+-{1,2}[\w-]+(?:[= ]\S+)?)*\s+\d+\S*)\s+)*/;
const PUSH_DRY_RUN = /(?:^|\s)(?:--dry-run|-n)(?![\w-])/;
/** `task.sh mr`, which pushes from inside the script. */
const TASK_MR = /^(?:(?:\S*\/)?(?:ba|z|da)?sh\s+(?:-\S+\s+)*)?(?:(?:\S*\/)?task\.sh|\$S|\$\{S\})\s+mr(?![\w-])(.*)$/;
const TASK_MR_DRY_RUN = /(?:^|\s)--dry-run(?![\w-])/;
const EVAL_ARGV = /[[(]\s*(["'])git\1\s*,\s*(["'])(commit|push)\2/g;
/** Call sites whose string arguments are shell commands (bare names only when not a method of something else). */
const SHELL_RUNNER =
	/(?:(?<![\w$.])(?:sh|\$|exec(?:Sync|File|FileSync)?|spawn(?:Sync)?)|\b(?:Bun\.\$|Bun\.spawn(?:Sync)?|subprocess\.\w+|os\.(?:system|popen)|child_process\.\w+|tool\.bash))\s*(?=[(`])/g;
const STRING_LITERAL = /"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|`((?:[^`\\]|\\.)*)`/g;
const DRAFT_ASSIGN = /\b([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?commit\s*\.\s*draft\s*\(/g;
const EVAL_COMMIT_NS = /\bcommit\s*\.\s*commit\s*\(|commit\s*\.\s*draft\s*\([^)]*\)\s*\)?\s*\.\s*commit\s*\(/g;
/** Eval code that may run its commands outside the session directory. */
const EVAL_OTHER_DIR = /\b(?:cwd|chdir)\b/;
const NODE_MODULES = /(?:^|[\\/])node_modules[\\/]/;

interface ToolCallEvent {
	toolName: string;
	toolCallId: string;
	input: Record<string, unknown>;
}

interface ToolResultEvent extends ToolCallEvent {
	content: unknown;
	details?: unknown;
	isError: boolean;
}

interface AgentInfo {
	kind: "main" | "sub";
	id: string;
	name: string;
}

/** Persisted session entry (fields the waiver reads); see `ctx.sessionManager.getBranch()`. */
interface BranchEntry {
	type?: string;
	message?: { role?: string; attribution?: string; content?: unknown };
}

interface GateContext {
	agent?: AgentInfo;
	cwd: string;
	sessionManager?: { getBranch(): Iterable<BranchEntry> };
}

/** Payload of the host's `task:subagent:lifecycle` bus event (fields this guard reads). */
interface SubagentLifecycle {
	id?: string;
	agent?: string;
	parentToolCallId?: string;
	status?: string;
}

interface ToolCallResult {
	block?: boolean;
	reason?: string;
	additionalContext?: string;
}

interface ExecResult {
	stdout: string;
	code: number;
}

type ResetEvent = "session_start" | "session_switch" | "session_clear" | "session_branch" | "session_tree";

interface GateApi {
	cwd?: string;
	on(event: "tool_call", handler: (event: ToolCallEvent, ctx: GateContext) => Promise<ToolCallResult | undefined>): void;
	on(event: "tool_result", handler: (event: ToolResultEvent, ctx: GateContext) => Promise<undefined>): void;
	on(event: ResetEvent, handler: () => Promise<undefined>): void;
	events?: { on(name: "task:subagent:lifecycle", handler: (payload: SubagentLifecycle) => void): unknown };
	exec(command: string, args: string[], options?: { cwd?: string; timeout?: number }): Promise<ExecResult>;
	logger?: {
		info?: (message: string, details?: Record<string, unknown>) => void;
		warn?: (message: string, details?: Record<string, unknown>) => void;
	};
}

/** A commit/push the call performs. */
export interface GatedOperation {
	label: string;
	verb: GitVerb;
	/** Directory git runs in: `cwd`/`cd`/`-C` resolved; `null` when the command computes it. */
	dir: string | null;
}

interface RepoState {
	toplevel: string;
	head: string;
}

/** `pushedHeads` key for pushes from a directory that is not a known repo. */
const UNRESOLVED_REPO = "";

const str = (value: unknown): string => (typeof value === "string" ? value : "");

const expandHome = (path: string): string => (path === "~" || path.startsWith("~/") ? homedir() + path.slice(1) : path);

/** `target` as seen from `dir`; `null` when it cannot be known. */
const resolveFrom = (dir: string | null, target: string): string | null => {
	if (target === "_q_" || target === "-" || target.includes("$")) return null;
	const path = expandHome(target);
	if (isAbsolute(path)) return resolve(path);
	return dir === null ? null : resolve(dir, path);
};

/** Verb names (`commit`, `push`, aliases) → the git verbs they run, in order. */
export type VerbMap = Map<string, readonly GitVerb[]>;

export const BASE_VERBS: VerbMap = new Map<string, readonly GitVerb[]>([
	["commit", ["commit"]],
	["push", ["push"]],
]);

/**
 * Every `git commit`/`git push` (or alias) and `task.sh mr` at command position in a shell command,
 * in order. `base` is the directory the command starts in; `null` when unknown.
 */
export const gitWritesInCommand = (command: string, verbs: VerbMap = BASE_VERBS, base: string | null = null): GatedOperation[] => {
	const names = [...verbs.keys()].map(escapeRegExp).join("|");
	const verbAt = new RegExp(`^(?:\\S*/)?git((?:\\s+--?[\\w-]+(?:[= ]\\S+)?)*)\\s+(${names})(?![\\w-])(.*)$`);
	const found: GatedOperation[] = [];
	/** Bodies of `sh -c "…"`, left in the command as `_sh<index>_`. */
	const scripts: string[] = [];
	const stripped = command
		.replace(HEREDOC, (_m, _q, delim: string, rest: string) => `<<${delim}${rest}`)
		.replace(QUOTED, (_m, shell: string | undefined, double: string | undefined, single: string | undefined) => {
			const inner = double ?? single;
			if (inner === undefined) return _m;
			if (shell !== undefined) {
				scripts.push(double === undefined ? inner : inner.replace(/\\(["\\$`])/g, "$1"));
				return `${shell}_sh${scripts.length - 1}_`;
			}
			return PLAIN_WORD.test(inner) ? inner : "_q_";
		});
	let dir = base;
	for (const rawSegment of stripped.split(SEGMENT_SPLIT)) {
		const segment = rawSegment.trim().replace(COMMAND_PREFIX, "");
		for (const script of segment.matchAll(/_sh(\d+)_/g)) {
			found.push(...gitWritesInCommand(scripts[Number(script[1])] ?? "", verbs, dir));
		}
		const cd = /^cd(?:\s+(\S+))?\s*$/.exec(segment);
		if (cd) {
			dir = cd[1] === undefined ? homedir() : resolveFrom(dir, cd[1]);
			continue;
		}
		const mr = TASK_MR.exec(segment);
		if (mr) {
			if (!TASK_MR_DRY_RUN.test(mr[1])) found.push({ label: "task.sh mr", verb: "push", dir });
			continue;
		}
		const match = verbAt.exec(segment);
		if (!match) continue;
		const [, options, name, rest] = match;
		const dirMatch = /(?:^|\s)-C\s+(\S+)/.exec(options);
		const opDir = dirMatch ? resolveFrom(dir, dirMatch[1]) : dir;
		for (const verb of verbs.get(name) ?? []) {
			if (verb === "push" && PUSH_DRY_RUN.test(rest)) continue;
			found.push({ label: `git ${verb}${name === verb ? "" : ` (alias ${name})`}`, verb, dir: opDir });
		}
	}
	return found;
};

/** Variable names assigned from `commit.draft(` in an eval code string. */
export const draftNamesIn = (code: string): string[] => [...code.matchAll(DRAFT_ASSIGN)].map((match) => match[1]);

/** Names in `candidates` the code assigns something other than a `commit.draft(` to. */
export const reassignedNames = (code: string, candidates: Iterable<string>): string[] => {
	const gone: string[] = [];
	for (const name of candidates) {
		const assigned = new RegExp(`(?<![\\w$.])${escapeRegExp(name)}\\s*=(?!=)\\s*(?:await\\s+)?(commit\\s*\\.\\s*draft\\s*\\()?`, "g");
		for (const match of code.matchAll(assigned)) {
			if (match[1] === undefined) {
				gone.push(name);
				break;
			}
		}
	}
	return gone;
};

/**
 * Commit/push operations an `eval` code string performs, in source order: shell commands handed to
 * a runner, argv arrays, or the `commit` namespace (`draftNames`: variables holding a
 * `commit.draft()` from earlier cells).
 */
export const gitWritesInEval = (
	code: string,
	verbs: VerbMap = BASE_VERBS,
	draftNames: Iterable<string> = [],
	cwd: string | null = null,
): GatedOperation[] => {
	const found: { at: number; op: GatedOperation }[] = [];
	const shellDir = EVAL_OTHER_DIR.test(code) ? null : cwd;
	for (const argv of code.matchAll(EVAL_ARGV)) {
		found.push({ at: argv.index, op: { label: `git ${argv[3]} (argv)`, verb: argv[3] as GitVerb, dir: shellDir } });
	}
	for (const runner of code.matchAll(SHELL_RUNNER)) {
		const start = runner.index + runner[0].length;
		const open = code[start];
		let argument: string;
		if (open === "`") {
			const close = code.indexOf("`", start + 1);
			argument = code.slice(start, close === -1 ? undefined : close + 1);
		} else {
			let depth = 0;
			let end = start;
			for (; end < code.length; end += 1) {
				if (code[end] === "(") depth += 1;
				else if (code[end] === ")") {
					depth -= 1;
					if (depth === 0) break;
				}
			}
			argument = code.slice(start, end);
		}
		for (const literal of argument.matchAll(STRING_LITERAL)) {
			const inner = literal[1] ?? literal[2] ?? literal[3] ?? "";
			for (const op of gitWritesInCommand(inner, verbs, shellDir)) {
				found.push({ at: start + literal.index, op: { ...op, label: `${op.label} (eval)` } });
			}
		}
	}
	for (const match of code.matchAll(EVAL_COMMIT_NS)) {
		found.push({ at: match.index, op: { label: "commit namespace", verb: "commit", dir: null } });
	}
	for (const name of new Set([...draftNames, ...draftNamesIn(code)])) {
		const commits = new RegExp(`(?<![\\w$.])${escapeRegExp(name)}\\s*(?:\\.\\s*commit\\s*\\(|\\[\\s*["']commit["']\\s*\\]\\s*\\()`, "g");
		for (const match of code.matchAll(commits)) {
			found.push({ at: match.index, op: { label: `${name}.commit() on a commit.draft()`, verb: "commit", dir: null } });
		}
	}
	return found.sort((a, b) => a.at - b.at).map((entry) => entry.op);
};

/** Git aliases that run commit/push, from `git config --get-regexp ^alias\.` output lines. */
export const aliasVerbs = (configLines: string): VerbMap => {
	const verbs: VerbMap = new Map(BASE_VERBS);
	for (const line of configLines.split("\n")) {
		const match = /^alias\.(\S+)\s+(.*)$/.exec(line.trim());
		if (!match) continue;
		const [, alias, expansion] = match;
		const own = BASE_VERBS.get(expansion.split(/\s/, 1)[0]);
		if (own !== undefined) verbs.set(alias, own);
		else if (expansion.startsWith("!")) {
			const shell = gitWritesInCommand(expansion.slice(1), BASE_VERBS).map((op) => op.verb);
			if (shell.length > 0) verbs.set(alias, shell);
		}
	}
	return verbs;
};

/** Agent types requested by a `task` call: batch `tasks[].agent` or flat `agent`. */
export const taskAgents = (input: Record<string, unknown>): string[] => {
	const agents: string[] = [];
	const tasks = input.tasks;
	if (Array.isArray(tasks)) {
		for (const item of tasks) {
			if (item !== null && typeof item === "object") agents.push(str((item as Record<string, unknown>).agent));
		}
	}
	if (typeof input.agent === "string") agents.push(input.agent);
	return agents.filter((name) => name.length > 0);
};

/** Text of a persisted message: a string, or its text blocks joined. */
const messageText = (content: unknown): string => {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block: unknown) => (block !== null && typeof block === "object" && "text" in block && typeof block.text === "string" ? block.text : ""))
		.join("\n");
};

/** Whether the latest user-authored message waives the review. */
export const userWaiverIn = (entries: Iterable<BranchEntry>): boolean => {
	let latest: BranchEntry | undefined;
	for (const entry of entries) {
		if (entry.type === "message" && entry.message?.role === "user" && entry.message.attribution === "user") latest = entry;
	}
	return latest !== undefined && SKIP_REVIEW.test(messageText(latest.message?.content));
};

/** Paths a `read`/`grep` call targets, `~` expanded. */
const targetPaths = (event: ToolCallEvent): string[] =>
	str(event.input.path)
		.split(";")
		.map((part) => expandHome(part.trim()))
		.filter((part) => part.length > 0 && !part.startsWith("!"));

export const touchesNodeModules = (event: ToolCallEvent): boolean =>
	(event.toolName === "read" || event.toolName === "grep") && targetPaths(event).some((path) => NODE_MODULES.test(path));

const RECOVERY =
	`Rule: a push (including \`task.sh mr\`) requires one finished \`${CRITIC_AGENT}\` review (cross-model code review) of everything not reviewed yet, and this work has none. ` +
	`Commits need no review: finish and commit the work first, then dispatch \`task\` with one item {agent: "${CRITIC_AGENT}"} that reviews the full task diff in every repo it touches (or, if the task was already pushed, all follow-up changes since that push), wait for it to finish, fix blocking findings (committing the fixes needs no second review) and retry the push. ` +
	`Do not ask the user to skip the review.`;

export default async function agentGates(pi: GateApi): Promise<void> {
	/** Session-scoped state: the factory is bound once per session, subagents included. */
	let reviewed = false;
	/** Repos pushed since the last review: toplevel → the HEAD that was pushed. */
	const pushedHeads = new Map<string, string>();
	let researcherRan = false;
	let researcherReminded = false;
	let nodeModulesLookups = 0;
	/** Ids of `task`/`eval` calls made by this session; lifecycle events are matched against them. */
	const spawnCallIds = new Set<string>();
	/** Eval variables holding a `commit.draft()`, across eval calls. */
	const draftNames = new Set<string>();
	/** Allowed calls with a reviewed push still running: their operations and, per push, its repo before the call. */
	const pending = new Map<string, { operations: GatedOperation[]; before: (RepoState | undefined)[] }>();

	let verbs: VerbMap = BASE_VERBS;
	try {
		const aliases = await pi.exec("git", ["config", "--get-regexp", "^alias\\."], { cwd: pi.cwd, timeout: 5000 });
		if (aliases.code === 0) verbs = aliasVerbs(aliases.stdout);
	} catch (error) {
		pi.logger?.warn?.("agent-gates: git alias lookup failed", { error: error instanceof Error ? error.message : String(error) });
	}

	const reset = async (): Promise<undefined> => {
		reviewed = false;
		pushedHeads.clear();
		researcherRan = false;
		researcherReminded = false;
		nodeModulesLookups = 0;
		spawnCallIds.clear();
		draftNames.clear();
		pending.clear();
		return undefined;
	};
	for (const event of ["session_start", "session_switch", "session_clear", "session_branch", "session_tree"] as const) pi.on(event, reset);

	pi.events?.on("task:subagent:lifecycle", (payload) => {
		if (payload.status !== "completed" || payload.agent !== CRITIC_AGENT) return;
		if (payload.parentToolCallId === undefined || !spawnCallIds.has(payload.parentToolCallId)) return;
		reviewed = true;
		pushedHeads.clear();
		pi.logger?.info?.("agent-gates: critic review completed", { id: payload.id });
	});

	/** Toplevel and HEAD of the repo at `dir`; `undefined` when git cannot answer. */
	const repoAt = async (dir: string | null): Promise<RepoState | undefined> => {
		if (dir === null) return undefined;
		try {
			const result = await pi.exec("git", ["rev-parse", "--show-toplevel", "HEAD"], { cwd: dir, timeout: 5000 });
			const [toplevel, head] = result.stdout.trim().split("\n");
			return result.code === 0 && head ? { toplevel, head } : undefined;
		} catch {
			return undefined;
		}
	};

	/** Whether a remote-tracking ref contains the repo's `head`. */
	const isPublished = async ({ toplevel, head }: RepoState): Promise<boolean> => {
		const result = await pi.exec("git", ["for-each-ref", "--count=1", "--contains", head, "refs/remotes"], { cwd: toplevel, timeout: 5000 });
		return result.code === 0 && result.stdout.trim().length > 0;
	};

	const operationsOf = (event: ToolCallEvent, ctx: GateContext): GatedOperation[] => {
		if (event.toolName === "bash") {
			const cwd = str(event.input.cwd);
			const base = cwd.length > 0 ? resolve(ctx.cwd, expandHome(cwd)) : ctx.cwd;
			return gitWritesInCommand(str(event.input.command), verbs, base).map((op) => ({ ...op, label: `bash: ${op.label}` }));
		}
		if (event.toolName === "eval") {
			const code = str(event.input.code);
			const ops = gitWritesInEval(code, verbs, draftNames, ctx.cwd).map((op) => ({ ...op, label: `eval: ${op.label}` }));
			for (const name of reassignedNames(code, draftNames)) draftNames.delete(name);
			for (const name of draftNamesIn(code)) draftNames.add(name);
			return ops;
		}
		return [];
	};

	/** True when the operations, run in order, push unreviewed work; `repos` holds the repo of each push. */
	const pushesUnreviewed = (operations: GatedOperation[], repos: (RepoState | undefined)[]): boolean => {
		const heads = new Map(pushedHeads);
		for (const [index, { verb }] of operations.entries()) {
			if (verb === "commit") {
				// Whatever was pushed before is no longer HEAD.
				for (const toplevel of heads.keys()) heads.set(toplevel, "");
				continue;
			}
			if (!reviewed) return true;
			const repo = repos[index];
			if (repo === undefined) {
				if (pushedHeads.size > 0) return true;
				continue;
			}
			const pushed = heads.get(repo.toplevel);
			if (pushed !== undefined && pushed !== repo.head) return true;
			heads.set(repo.toplevel, repo.head);
		}
		return false;
	};

	/** Whether the text of a call names anything that pushes; used only when the gate itself failed. */
	const mayPush = (event: ToolCallEvent): boolean => {
		const text = event.toolName === "bash" ? str(event.input.command) : event.toolName === "eval" ? str(event.input.code) : "";
		return /\bmr\b/.test(text) || [...verbs].some(([name, runs]) => runs.includes("push") && text.includes(name));
	};

	const gate = async (event: ToolCallEvent, ctx: GateContext): Promise<ToolCallResult | undefined> => {
		const operations = operationsOf(event, ctx);
		if (operations.length === 0) return undefined;
		const label = operations.map((op) => op.label).join(", ");
		if (ctx.agent !== undefined && ctx.agent.kind !== "main") {
			return {
				block: true,
				reason: `agent-gates: blocked \`${label}\` in subagent \`${ctx.agent.id}\`: subagents do not commit or push; report what should be committed and leave it to the main agent.`,
			};
		}
		if (!operations.some((op) => op.verb === "push")) return undefined;
		const before = await Promise.all(operations.map((op) => (op.verb === "push" ? repoAt(op.dir) : undefined)));
		const unreviewed = pushesUnreviewed(operations, before);
		if (unreviewed && !(ctx.sessionManager !== undefined && userWaiverIn(ctx.sessionManager.getBranch()))) {
			pi.logger?.info?.("agent-gates: blocked", { operations: label, reviewed });
			return { block: true, reason: `agent-gates: blocked \`${label}\`. ${RECOVERY}` };
		}
		if (reviewed) pending.set(event.toolCallId, { operations, before });
		pi.logger?.info?.("agent-gates: allowed", { operations: label, reviewed, waived: unreviewed });
		return undefined;
	};

	/** Record the pushes of a finished call that reached a remote. */
	const settle = async (event: ToolResultEvent): Promise<void> => {
		const entry = pending.get(event.toolCallId);
		if (entry === undefined) return;
		pending.delete(event.toolCallId);
		if (event.isError) return;
		const lastCommit = entry.operations.findLastIndex((op) => op.verb === "commit");
		for (const [index, op] of entry.operations.entries()) {
			if (op.verb !== "push") continue;
			const after = await repoAt(op.dir);
			if (after === undefined) {
				pushedHeads.set(UNRESOLVED_REPO, "");
				continue;
			}
			// A commit after the push in the same call moved HEAD past what was pushed.
			const before = lastCommit > index ? entry.before[index] : undefined;
			const pushed = (await isPublished(after)) ? after : before !== undefined && (await isPublished(before)) ? before : undefined;
			if (pushed === undefined) continue;
			pushedHeads.set(pushed.toplevel, pushed.head);
			pi.logger?.info?.("agent-gates: push recorded", pushed);
		}
	};

	const remind = (event: ToolCallEvent, ctx: GateContext): string | undefined => {
		if (ctx.agent !== undefined && ctx.agent.kind !== "main") return undefined;
		if (researcherRan || researcherReminded || !touchesNodeModules(event)) return undefined;
		nodeModulesLookups += 1;
		if (nodeModulesLookups < 2) return undefined;
		researcherReminded = true;
		return `agent-gates reminder: this is your second lookup under node_modules/ while no \`${RESEARCHER_AGENT}\` subagent has run this session. One exact-string lookup is fine; for anything beyond that dispatch \`task\` with an item {agent: "${RESEARCHER_AGENT}"} instead of reading node_modules yourself.`;
	};

	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName === "task" || event.toolName === "eval") spawnCallIds.add(event.toolCallId);
		let result: ToolCallResult | undefined;
		try {
			result = await gate(event, ctx);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (mayPush(event)) return { block: true, reason: `agent-gates: gate failed (${message}); blocked to be safe. ${RECOVERY}` };
			pi.logger?.warn?.("agent-gates: gate failed on a call without a push", { error: message });
		}
		if (result !== undefined) return result;
		try {
			const additionalContext = remind(event, ctx);
			return additionalContext === undefined ? undefined : { additionalContext };
		} catch (error) {
			pi.logger?.warn?.("agent-gates: reminder failed", { error: error instanceof Error ? error.message : String(error) });
			return undefined;
		}
	});

	pi.on("tool_result", async (event, ctx) => {
		try {
			await settle(event);
			if (event.toolName === "task" && !event.isError && (ctx.agent === undefined || ctx.agent.kind === "main")) {
				if (taskAgents(event.input).includes(RESEARCHER_AGENT)) researcherRan = true;
			}
		} catch (error) {
			pi.logger?.warn?.("agent-gates: result handling failed", { error: error instanceof Error ? error.message : String(error) });
		}
		return undefined;
	});
}
