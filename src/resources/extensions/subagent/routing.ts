/**
 * Config-driven subagent routing
 *
 * Reads ~/.gsd-cursor/agent/routing.json to determine which backend
 * (pi process or Cursor CLI) handles each agent invocation.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@gsd/pi-coding-agent";

export type BackendType = "pi" | "cursor-cli";

export interface RoutingRule {
	agent: string;
	backend: BackendType;
	cursorFlags?: string[];
	cursorModel?: string;
	cursorMode?: "agent" | "plan" | "ask";
}

export interface RoutingConfig {
	defaultBackend: BackendType;
	cursorCliPath: string;
	cursorDefaultFlags: string[];
	rules: RoutingRule[];
}

export interface ResolvedBackend {
	type: BackendType;
	cursorCliPath?: string;
	cursorFlags?: string[];
	cursorModel?: string;
	cursorMode?: "agent" | "plan" | "ask";
}

const DEFAULT_CONFIG: RoutingConfig = {
	defaultBackend: "pi",
	cursorCliPath: "agent",
	cursorDefaultFlags: ["--force", "--output-format", "stream-json", "--trust", "--approve-mcps"],
	rules: [],
};

let _cachedConfig: RoutingConfig | null = null;
let _cachedMtime: number = 0;

function getRoutingConfigPath(): string {
	return path.join(getAgentDir(), "routing.json");
}

export function loadRoutingConfig(): RoutingConfig {
	const configPath = getRoutingConfigPath();

	try {
		const stats = fs.statSync(configPath);
		if (_cachedConfig && stats.mtimeMs === _cachedMtime) {
			return _cachedConfig;
		}

		const raw = fs.readFileSync(configPath, "utf-8");
		const parsed = JSON.parse(raw) as Partial<RoutingConfig>;

		_cachedConfig = {
			defaultBackend: parsed.defaultBackend ?? DEFAULT_CONFIG.defaultBackend,
			cursorCliPath: parsed.cursorCliPath ?? DEFAULT_CONFIG.cursorCliPath,
			cursorDefaultFlags: parsed.cursorDefaultFlags ?? DEFAULT_CONFIG.cursorDefaultFlags,
			rules: Array.isArray(parsed.rules) ? parsed.rules : DEFAULT_CONFIG.rules,
		};
		_cachedMtime = stats.mtimeMs;
		return _cachedConfig;
	} catch {
		return DEFAULT_CONFIG;
	}
}

export function resolveBackend(agentName: string): ResolvedBackend {
	const config = loadRoutingConfig();

	const rule = config.rules.find(
		(r) => r.agent === agentName || r.agent === "*",
	);

	if (rule && rule.backend === "cursor-cli") {
		return {
			type: "cursor-cli",
			cursorCliPath: config.cursorCliPath,
			cursorFlags: rule.cursorFlags ?? config.cursorDefaultFlags,
			cursorModel: rule.cursorModel,
			cursorMode: rule.cursorMode,
		};
	}

	if (!rule && config.defaultBackend === "cursor-cli") {
		return {
			type: "cursor-cli",
			cursorCliPath: config.cursorCliPath,
			cursorFlags: config.cursorDefaultFlags,
		};
	}

	return { type: "pi" };
}

export function invalidateRoutingCache(): void {
	_cachedConfig = null;
	_cachedMtime = 0;
}
