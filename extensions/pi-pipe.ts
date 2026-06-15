import type {
	ExtensionAPI,
	ExtensionCommandContext,
	Theme,
} from "@earendil-works/pi-coding-agent";
import {
	matchesKey,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
const DEFAULT_OVERLAY_LINES = 24;

type DisplayMode = "overlay" | "native" | "auto";

type AssistantEntry = {
	type: string;
	message?: {
		role?: string;
		content?: unknown;
	};
};

type TextBlock = {
	type?: string;
	text?: string;
};

type PipeOptions = {
	command: string;
	display: DisplayMode;
	timeoutMs: number;
	maxOutputBytes: number;
};

type CommandResult = {
	stdout: string;
	stderr: string;
	code: number | null;
	signal: NodeJS.Signals | null;
	timedOut: boolean;
	truncated: boolean;
};

const parsePositiveInt = (
	value: string | undefined,
	fallback: number,
): number => {
	if (!value) return fallback;
	const parsed = Number.parseInt(value, 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const isDisplayMode = (value: string): value is DisplayMode =>
	value === "overlay" || value === "native" || value === "auto";

const defaultDisplayMode = (): DisplayMode => {
	const value = process.env.PI_PIPE_DISPLAY;
	return value && isDisplayMode(value) ? value : "overlay";
};

const splitLeadingToken = (
	text: string,
): { token: string; remainder: string } => {
	const nextSpace = text.indexOf(" ");
	return {
		token: nextSpace === -1 ? text : text.slice(0, nextSpace),
		remainder: nextSpace === -1 ? "" : text.slice(nextSpace + 1).trimStart(),
	};
};

type ParseState = Pick<PipeOptions, "display" | "timeoutMs" | "maxOutputBytes">;

const fixedDisplayOptions: Record<string, DisplayMode> = {
	"--overlay": "overlay",
	"--native": "native",
	"--auto": "auto",
};

const applyPipeOption = (token: string, state: ParseState): boolean => {
	const fixedDisplay = fixedDisplayOptions[token];
	if (fixedDisplay) {
		state.display = fixedDisplay;
		return true;
	}

	if (token.startsWith("--display=")) {
		const value = token.slice("--display=".length);
		if (!isDisplayMode(value)) return false;
		state.display = value;
		return true;
	}

	if (token.startsWith("--timeout=")) {
		state.timeoutMs = parsePositiveInt(
			token.slice("--timeout=".length),
			state.timeoutMs,
		);
		return true;
	}

	if (token.startsWith("--max-output-bytes=")) {
		state.maxOutputBytes = parsePositiveInt(
			token.slice("--max-output-bytes=".length),
			state.maxOutputBytes,
		);
		return true;
	}

	return false;
};

const parsePipeArgs = (
	args: string,
	fallbackDisplay: DisplayMode,
): PipeOptions => {
	let rest = args.trim();
	const state: ParseState = {
		display: fallbackDisplay,
		timeoutMs: parsePositiveInt(
			process.env.PI_PIPE_TIMEOUT_MS,
			DEFAULT_TIMEOUT_MS,
		),
		maxOutputBytes: parsePositiveInt(
			process.env.PI_PIPE_MAX_OUTPUT_BYTES,
			DEFAULT_MAX_OUTPUT_BYTES,
		),
	};

	while (rest.startsWith("--")) {
		if (rest === "--") return { command: "", ...state };
		if (rest.startsWith("-- "))
			return { command: rest.slice(3).trimStart(), ...state };

		const { token, remainder } = splitLeadingToken(rest);
		if (!applyPipeOption(token, state)) break;
		rest = remainder;
	}

	return { command: rest, ...state };
};

const extractTextParts = (content: unknown): string[] => {
	if (typeof content === "string") return [content];
	if (!Array.isArray(content)) return [];

	return content
		.filter(
			(part): part is TextBlock => Boolean(part) && typeof part === "object",
		)
		.filter((part) => part.type === "text" && typeof part.text === "string")
		.map((part) => part.text ?? "");
};

const getLastAssistantText = (ctx: ExtensionCommandContext): string => {
	const branch = ctx.sessionManager.getBranch() as AssistantEntry[];

	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry?.type !== "message" || entry.message?.role !== "assistant")
			continue;

		const text = extractTextParts(entry.message.content).join("\n").trim();
		if (text.length > 0) return text;
	}

	return "";
};

const runCommandWithInput = async (
	command: string,
	input: string,
	cwd: string,
	timeoutMs: number,
	maxOutputBytes: number,
): Promise<CommandResult> =>
	new Promise((resolve, reject) => {
		const shell = process.env.SHELL || "/bin/sh";
		const child = spawn(shell, ["-lc", command], {
			cwd,
			env: process.env,
			stdio: ["pipe", "pipe", "pipe"],
		});

		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		let totalBytes = 0;
		let truncated = false;
		let timedOut = false;

		const append = (chunk: Buffer, target: Buffer[]) => {
			if (truncated) return;

			const remaining = maxOutputBytes - totalBytes;
			if (chunk.byteLength > remaining) {
				if (remaining > 0) target.push(chunk.subarray(0, remaining));
				totalBytes = maxOutputBytes;
				truncated = true;
				child.kill("SIGTERM");
				return;
			}

			target.push(chunk);
			totalBytes += chunk.byteLength;
		};

		const timeout = setTimeout(() => {
			timedOut = true;
			child.kill("SIGTERM");
		}, timeoutMs);

		child.once("error", (error) => {
			clearTimeout(timeout);
			reject(error);
		});

		child.stdout.on("data", (chunk: Buffer) => append(chunk, stdoutChunks));
		child.stderr.on("data", (chunk: Buffer) => append(chunk, stderrChunks));

		child.once("close", (code, signal) => {
			clearTimeout(timeout);
			resolve({
				stdout: Buffer.concat(stdoutChunks).toString("utf8"),
				stderr: Buffer.concat(stderrChunks).toString("utf8"),
				code,
				signal,
				timedOut,
				truncated,
			});
		});

		child.stdin.end(input);
	});

const shellQuote = (value: string): string =>
	`'${value.replaceAll("'", `'"'"'`)}'`;

const titleFor = (command: string, result: CommandResult): string => {
	if (result.timedOut) return `pi-pipe timed out: ${command}`;
	if (result.truncated) return `pi-pipe truncated: ${command}`;
	if (result.signal) return `pi-pipe ${result.signal}: ${command}`;
	return `pi-pipe exit ${result.code ?? "?"}: ${command}`;
};

const formatOutput = (
	command: string,
	input: string,
	result: CommandResult,
): string => {
	const sections = [
		`$ ${command}`,
		`input: ${input.length.toLocaleString()} chars`,
	];

	if (result.timedOut)
		sections.push("warning: command timed out and was terminated");
	if (result.truncated)
		sections.push(
			"warning: output exceeded the configured byte limit and was truncated",
		);
	if (result.signal) sections.push(`signal: ${result.signal}`);
	else sections.push(`exit code: ${result.code ?? "unknown"}`);

	if (result.stdout.trim().length > 0) {
		sections.push("", "stdout:", result.stdout.replace(/\s+$/, ""));
	}
	if (result.stderr.trim().length > 0) {
		sections.push("", "stderr:", result.stderr.replace(/\s+$/, ""));
	}
	if (result.stdout.trim().length === 0 && result.stderr.trim().length === 0) {
		sections.push("", "(no output)");
	}

	return sections.join("\n");
};

const nativePagerScript = (filePath: string): string => {
	const quotedFile = shellQuote(filePath);
	return [
		`file=${quotedFile}`,
		"if command -v less >/dev/null 2>&1; then",
		'  less -R "$file"',
		"else",
		'  cat "$file"',
		"  printf '\\n[press Enter to close]'",
		"  read _",
		"fi",
	].join("\n");
};

const tryShowNativePopup = async (
	pi: ExtensionAPI,
	title: string,
	body: string,
): Promise<string | undefined> => {
	const dir = await mkdtemp(join(tmpdir(), "pi-pipe-"));
	const outputPath = join(dir, "output.txt");
	await writeFile(outputPath, body, "utf8");

	const script = nativePagerScript(outputPath);
	const timeout = 60 * 60 * 1000;

	if (process.env.TMUX) {
		const result = await pi.exec(
			"tmux",
			[
				"display-popup",
				"-E",
				"-w",
				"90%",
				"-h",
				"80%",
				"-T",
				title,
				"sh",
				"-lc",
				script,
			],
			{ timeout },
		);
		if (result.code === 0) return outputPath;
	}

	if (process.env.ZELLIJ) {
		const result = await pi.exec(
			"zellij",
			[
				"run",
				"--floating",
				"--close-on-exit",
				"--name",
				title,
				"--",
				"sh",
				"-lc",
				script,
			],
			{ timeout },
		);
		if (result.code === 0) return outputPath;
	}

	if (process.env.KITTY_WINDOW_ID) {
		const result = await pi.exec(
			"kitty",
			["@", "launch", "--type=overlay", "--title", title, "sh", "-lc", script],
			{ timeout },
		);
		if (result.code === 0) return outputPath;
	}

	return undefined;
};

class OutputOverlay {
	private readonly theme: Theme;
	private readonly title: string;
	private readonly body: string;
	private readonly done: () => void;
	private readonly viewportLines: number;
	private scroll = 0;
	private cacheWidth = -1;
	private cachedBodyLines: string[] = [];

	constructor(theme: Theme, title: string, body: string, done: () => void) {
		this.theme = theme;
		this.title = title;
		this.body = body;
		this.done = done;
		this.viewportLines = parsePositiveInt(
			process.env.PI_PIPE_OVERLAY_LINES,
			DEFAULT_OVERLAY_LINES,
		);
	}

	handleInput(data: string): void {
		if (this.shouldClose(data)) {
			this.done();
			return;
		}

		const delta = this.scrollDelta(data);
		if (delta !== 0) this.scrollBy(delta);
		else if (data === "g") this.scrollTo(0);
		else if (data === "G") this.scrollTo(Number.POSITIVE_INFINITY);
	}

	private shouldClose(data: string): boolean {
		return (
			matchesKey(data, "escape") || matchesKey(data, "return") || data === "q"
		);
	}

	private scrollDelta(data: string): number {
		if (matchesKey(data, "up") || data === "k") return -1;
		if (matchesKey(data, "down") || data === "j") return 1;
		if (matchesKey(data, "pageUp") || data === "b") return -this.viewportLines;
		if (matchesKey(data, "pageDown") || data === "f" || data === " ")
			return this.viewportLines;
		return 0;
	}

	render(width: number): string[] {
		const w = Math.max(24, width);
		const innerWidth = Math.max(1, w - 2);
		const bodyLines = this.getBodyLines(innerWidth - 2);
		const maxScroll = Math.max(0, bodyLines.length - this.viewportLines);
		this.scroll = Math.min(this.scroll, maxScroll);

		const th = this.theme;
		const lines: string[] = [];
		const topTitle = ` ${this.title} `;
		const top = `╭${truncateToWidth(topTitle, innerWidth, "").padEnd(innerWidth, "─")}╮`;
		lines.push(th.fg("border", top));

		const visible = bodyLines.slice(
			this.scroll,
			this.scroll + this.viewportLines,
		);
		for (const line of visible) lines.push(this.row(line, innerWidth));
		for (let i = visible.length; i < this.viewportLines; i++)
			lines.push(this.row("", innerWidth));

		const footer = ` ${this.scroll + 1}-${Math.min(bodyLines.length, this.scroll + this.viewportLines)}/${bodyLines.length}  ↑↓/PgUp/PgDn scroll  Enter/Esc/q close `;
		lines.push(this.row(th.fg("dim", footer), innerWidth));
		lines.push(th.fg("border", `╰${"─".repeat(innerWidth)}╯`));
		return lines;
	}

	invalidate(): void {
		this.cacheWidth = -1;
		this.cachedBodyLines = [];
	}

	private row(content: string, innerWidth: number): string {
		const truncated = truncateToWidth(content, innerWidth, "…");
		const padding = " ".repeat(
			Math.max(0, innerWidth - visibleWidth(truncated)),
		);
		return (
			this.theme.fg("border", "│") +
			truncated +
			padding +
			this.theme.fg("border", "│")
		);
	}

	private getBodyLines(width: number): string[] {
		if (this.cacheWidth === width) return this.cachedBodyLines;

		const lines: string[] = [];
		for (const rawLine of this.body.replace(/\r\n/g, "\n").split("\n")) {
			if (rawLine.length === 0) {
				lines.push("");
				continue;
			}
			lines.push(...wrapTextWithAnsi(rawLine, Math.max(1, width)));
		}

		this.cacheWidth = width;
		this.cachedBodyLines = lines.length > 0 ? lines : ["(no output)"];
		return this.cachedBodyLines;
	}

	private scrollBy(delta: number): void {
		this.scrollTo(this.scroll + delta);
	}

	private scrollTo(value: number): void {
		this.scroll = Math.max(0, value);
	}
}

const showOverlay = async (
	ctx: ExtensionCommandContext,
	title: string,
	body: string,
) => {
	if (ctx.mode !== "tui") {
		if (ctx.hasUI) ctx.ui.notify(title, "info");
		return;
	}

	await ctx.ui.custom<void>(
		(_tui, theme, _keybindings, done) =>
			new OutputOverlay(theme, title, body, done),
		{
			overlay: true,
			overlayOptions: {
				anchor: "center",
				width: "90%",
				minWidth: 50,
				maxHeight: "80%",
				margin: 1,
			},
		},
	);
};

const handlePipe = async (
	pi: ExtensionAPI,
	args: string,
	ctx: ExtensionCommandContext,
	fallbackDisplay: DisplayMode,
) => {
	await ctx.waitForIdle();

	const options = parsePipeArgs(args, fallbackDisplay);
	if (!options.command) {
		const usage = [
			"Usage:",
			"  /pipe <command>",
			"  /pipe-popup <command>",
			"  /pipe --native <command>",
			"",
			"The last assistant text response is written to the command's stdin.",
			"Use `--` before commands that start with a dash.",
		].join("\n");
		await showOverlay(ctx, "pi-pipe usage", usage);
		return;
	}

	const input = getLastAssistantText(ctx);
	if (!input) {
		if (ctx.hasUI)
			ctx.ui.notify("No previous assistant text response found", "warning");
		return;
	}

	if (ctx.hasUI) ctx.ui.notify(`Running: ${options.command}`, "info");
	const result = await runCommandWithInput(
		options.command,
		input,
		ctx.cwd,
		options.timeoutMs,
		options.maxOutputBytes,
	);
	const body = formatOutput(options.command, input, result);
	const title = titleFor(options.command, result);

	if (options.display === "native" || options.display === "auto") {
		const outputPath = await tryShowNativePopup(pi, title, body);
		if (outputPath) {
			if (ctx.hasUI) ctx.ui.notify(`pi-pipe output: ${outputPath}`, "info");
			return;
		}

		if (options.display === "native" && ctx.hasUI) {
			ctx.ui.notify(
				"No native popup was available; showing pi overlay instead",
				"warning",
			);
		}
	}

	await showOverlay(ctx, title, body);
};

export default function (pi: ExtensionAPI) {
	pi.registerCommand("pipe", {
		description:
			"Pipe the last assistant response into a shell command and show output in an overlay",
		handler: async (args, ctx) =>
			handlePipe(pi, args, ctx, defaultDisplayMode()),
	});

	pi.registerCommand("pipe-popup", {
		description:
			"Pipe the last assistant response into a shell command and prefer a native terminal popup",
		handler: async (args, ctx) => handlePipe(pi, args, ctx, "auto"),
	});
}
