/**
 * Cursor CLI runner for subagent dispatch
 *
 * Spawns a Cursor CLI agent process (`agent -p --force ...`) instead of
 * a pi process. Parses stream-json NDJSON output for progress tracking.
 */

import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Message } from "@gsd/pi-ai";
import type { ResolvedBackend } from "./routing.js";
import type { AgentConfig } from "./agents.js";

interface CursorMessageContent {
	type: string;
	text?: string;
	id?: string;
	name?: string;
	arguments?: Record<string, unknown>;
}

interface CursorMessage {
	role: string;
	content: CursorMessageContent[];
}

interface CursorEvent {
	type: "system" | "user" | "assistant" | "tool_call" | "result";
	subtype?: string;
	message?: CursorMessage;
	result?: string;
	is_error?: boolean;
	duration_ms?: number;
	duration_api_ms?: number;
	session_id?: string;
	usage?: {
		inputTokens?: number;
		outputTokens?: number;
		cacheReadTokens?: number;
		cacheWriteTokens?: number;
	};
	[key: string]: unknown;
}

interface UsageStats {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextTokens: number;
	turns: number;
}

export interface CursorResult {
	agent: string;
	agentSource: "user" | "project" | "unknown";
	task: string;
	exitCode: number;
	messages: Message[];
	stderr: string;
	usage: UsageStats;
	model?: string;
	stopReason?: string;
	errorMessage?: string;
	step?: number;
	backend: "cursor-cli";
}

const liveCursorProcesses = new Set<ChildProcess>();

export async function stopLiveCursorAgents(): Promise<void> {
	const active = Array.from(liveCursorProcesses);
	if (active.length === 0) return;

	for (const proc of active) {
		try {
			proc.kill("SIGTERM");
		} catch { /* ignore */ }
	}

	await Promise.all(
		active.map(
			(proc) =>
				new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, 2000);
					proc.once("exit", () => {
						clearTimeout(timer);
						resolve();
					});
				}),
		),
	);

	for (const proc of active) {
		if (proc.exitCode === null) {
			try {
				proc.kill("SIGKILL");
			} catch { /* ignore */ }
		}
	}
}

function readFileQuiet(filePath: string, maxChars = 8000): string | null {
	try {
		const content = fs.readFileSync(filePath, "utf-8");
		if (content.length > maxChars) {
			return content.slice(0, maxChars) + "\n\n... (truncated)";
		}
		return content;
	} catch {
		return null;
	}
}

function findGsdRoot(cwd: string): { root: string; format: "gsd" | "planning" } | null {
	const gsdDir = path.join(cwd, ".gsd");
	if (fs.existsSync(gsdDir) && fs.statSync(gsdDir).isDirectory()) {
		return { root: gsdDir, format: "gsd" };
	}
	const planningDir = path.join(cwd, ".planning");
	if (fs.existsSync(planningDir) && fs.statSync(planningDir).isDirectory()) {
		return { root: planningDir, format: "planning" };
	}
	return null;
}

function buildGsdContextBlock(cwd: string, task: string): string {
	const gsd = findGsdRoot(cwd);
	if (!gsd) return "";

	const sections: string[] = [];

	const stateContent = readFileQuiet(path.join(gsd.root, "STATE.md"), 4000);
	if (stateContent) {
		sections.push(`<gsd_state>\n${stateContent.trim()}\n</gsd_state>`);
	}

	const projectContent = readFileQuiet(path.join(gsd.root, "PROJECT.md"), 3000);
	if (projectContent) {
		sections.push(`<gsd_project>\n${projectContent.trim()}\n</gsd_project>`);
	}

	const roadmapContent = readFileQuiet(path.join(gsd.root, "ROADMAP.md"), 6000);
	if (roadmapContent) {
		sections.push(`<gsd_roadmap>\n${roadmapContent.trim()}\n</gsd_roadmap>`);
	}

	const planPathMatch = task.match(/(?:PLAN\.md|plan\.md).*?(?:at\s+)?([^\s"']+PLAN\.md)/i)
		?? task.match(/([^\s"']*\d+-\d+-PLAN\.md)/i)
		?? task.match(/\.(?:planning|gsd)\/[^\s"']+PLAN\.md/i);

	if (planPathMatch) {
		const planPath = planPathMatch[0].startsWith(".")
			? path.join(cwd, planPathMatch[0])
			: path.join(cwd, planPathMatch[1] ?? planPathMatch[0]);
		const planContent = readFileQuiet(planPath, 12000);
		if (planContent) {
			sections.push(`<gsd_task_plan source="${planPathMatch[0]}">\n${planContent.trim()}\n</gsd_task_plan>`);
		}
	}

	if (sections.length === 0) return "";

	return [
		"",
		"<gsd_context>",
		"The following GSD project context is provided for reference. Use it to understand the project state, goals, and current phase.",
		"",
		...sections,
		"</gsd_context>",
		"",
	].join("\n");
}

function buildCursorPrompt(agent: AgentConfig, task: string, cwd: string): string {
	const parts: string[] = [];

	if (agent.systemPrompt.trim()) {
		parts.push(agent.systemPrompt.trim());
		parts.push("");
	}

	const gsdContext = buildGsdContextBlock(cwd, task);
	if (gsdContext) {
		parts.push(gsdContext);
	}

	parts.push(`Task: ${task}`);

	return parts.join("\n");
}

function resolveCursorBinary(cliPath: string): string {
	if (path.isAbsolute(cliPath) && fs.existsSync(cliPath)) return cliPath;

	const localBin = path.join(os.homedir(), ".local", "bin", cliPath);
	if (fs.existsSync(localBin)) return localBin;

	const nvmBin = path.join(os.homedir(), ".nvm", "versions", "node", process.version, "bin", cliPath);
	if (fs.existsSync(nvmBin)) return nvmBin;

	return cliPath;
}

export async function runCursorAgent(
	backend: ResolvedBackend,
	agent: AgentConfig,
	task: string,
	cwd: string,
	step: number | undefined,
	signal: AbortSignal | undefined,
	onProgress: ((text: string, usage: UsageStats) => void) | undefined,
): Promise<CursorResult> {
	const cursorBin = resolveCursorBinary(backend.cursorCliPath!);
	const flags = [...(backend.cursorFlags ?? [])];

	if (backend.cursorModel) {
		flags.push("--model", backend.cursorModel);
	} else if (agent.model) {
		flags.push("--model", agent.model);
	}

	if (backend.cursorMode) {
		flags.push("--mode", backend.cursorMode);
	}

	flags.push("--workspace", cwd);

	const prompt = buildCursorPrompt(agent, task, cwd);

	const result: CursorResult = {
		agent: agent.name,
		agentSource: agent.source,
		task,
		exitCode: 0,
		messages: [],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		model: backend.cursorModel ?? agent.model,
		step,
		backend: "cursor-cli",
	};

	let wasAborted = false;

	const exitCode = await new Promise<number>((resolve) => {
		const promptTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-dispatch-"));
		const promptTmpFile = path.join(promptTmpDir, "prompt.txt");
		fs.writeFileSync(promptTmpFile, prompt, { encoding: "utf-8", mode: 0o600 });

		const shellFlags = flags.map(f => `'${f.replace(/'/g, "'\\''")}'`).join(" ");
		const shellCmd = `'${cursorBin}' -p ${shellFlags} < '${promptTmpFile}'`;
		const proc = spawn("sh", ["-c", shellCmd], {
			cwd,
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env },
		});

		liveCursorProcesses.add(proc);
		let buffer = "";
		let lastAssistantText = "";

		const processLine = (line: string) => {
			if (!line.trim()) return;

			let event: CursorEvent;
			try {
				event = JSON.parse(line);
			} catch {
				return;
			}

			if (event.type === "assistant" && event.message?.content) {
				for (const part of event.message.content) {
					if (part.type === "text" && part.text) {
						lastAssistantText = part.text;
					}
				}
				result.usage.turns++;
				onProgress?.(lastAssistantText, result.usage);
			}

			if (event.type === "result") {
				if (event.is_error) {
					result.stopReason = "error";
					result.errorMessage = (event.result as string) ?? "Cursor CLI error";
				} else if (typeof event.result === "string" && event.result) {
					lastAssistantText = event.result;
				}
				if (event.usage) {
					result.usage.input = event.usage.inputTokens ?? 0;
					result.usage.output = event.usage.outputTokens ?? 0;
					result.usage.cacheRead = event.usage.cacheReadTokens ?? 0;
					result.usage.cacheWrite = event.usage.cacheWriteTokens ?? 0;
				}
				if (event.duration_ms) {
					result.usage.cost = (event.duration_ms / 1000) * 0.001;
				}
			}
		};

		proc.stdout.on("data", (data: Buffer) => {
			buffer += data.toString();
			const lines = buffer.split("\n");
			buffer = lines.pop() || "";
			for (const line of lines) processLine(line);
		});

		proc.stderr.on("data", (data: Buffer) => {
			result.stderr += data.toString();
		});

		proc.on("close", (code) => {
			liveCursorProcesses.delete(proc);
			if (buffer.trim()) processLine(buffer);

			if (lastAssistantText) {
				result.messages = [{
					role: "assistant",
					content: [{ type: "text", text: lastAssistantText }],
				} as Message];
			}

			try { fs.unlinkSync(promptTmpFile); } catch { /* ignore */ }
			try { fs.rmdirSync(promptTmpDir); } catch { /* ignore */ }
			resolve(code ?? 0);
		});

		proc.on("error", (err) => {
			liveCursorProcesses.delete(proc);
			result.stderr += `Failed to spawn Cursor CLI: ${err.message}`;
			try { fs.unlinkSync(promptTmpFile); } catch { /* ignore */ }
			try { fs.rmdirSync(promptTmpDir); } catch { /* ignore */ }
			resolve(1);
		});

		if (signal) {
			const killProc = () => {
				wasAborted = true;
				proc.kill("SIGTERM");
				setTimeout(() => {
					if (!proc.killed) proc.kill("SIGKILL");
				}, 5000);
			};
			if (signal.aborted) killProc();
			else signal.addEventListener("abort", killProc, { once: true });
		}
	});

	result.exitCode = exitCode;
	if (wasAborted) throw new Error("Cursor agent was aborted");

	if (result.messages.length === 0) {
		const fallback = result.stderr
			? `Cursor CLI error: ${result.stderr}`
			: "(Cursor CLI produced no parseable output)";
		result.messages = [{
			role: "assistant",
			content: [{ type: "text", text: fallback }],
		} as Message];
	}

	return result;
}
