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
type ExecutionMode = "capture" | "tty";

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
	execution: ExecutionMode;
	hold: boolean;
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
	return value && isDisplayMode(value) ? value : "auto";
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

type ParseState = Pick<
	PipeOptions,
	"display" | "execution" | "hold" | "timeoutMs" | "maxOutputBytes"
>;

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

	if (token === "--tty" || token === "--interactive") {
		state.execution = "tty";
		if (state.display === "overlay") state.display = "auto";
		return true;
	}

	if (token === "--hold") {
		state.hold = true;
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
		execution: "capture",
		hold: false,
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

const runKittenOverlayCommand = async (
	command: string,
	input: string,
	cwd: string,
	timeoutMs: number,
	launchOptions: { hold: boolean },
): Promise<CommandResult> => {
	const dir = await mkdtemp(join(tmpdir(), "pi-pipe-"));
	const inputPath = join(dir, "input.md");
	await writeFile(inputPath, input, "utf8");

	const script = `cat ${shellQuote(inputPath)} | ${command}`;
	const holdArg = launchOptions.hold ? " --hold" : "";
	return runCommandWithInput(
		`kitten @ launch --type=overlay --cwd=current${holdArg} sh -c ${shellQuote(script)}`,
		"",
		cwd,
		timeoutMs,
		DEFAULT_MAX_OUTPUT_BYTES,
	);
};

const shellQuote = (value: string): string =>
	`'${value.replaceAll("'", `'"'"'`)}'`;

const titleFor = (command: string, result: CommandResult): string => {
	if (result.timedOut) return `pi-pipe timed out: ${command}`;
	if (result.truncated) return `pi-pipe truncated: ${command}`;
	if (result.signal) return `pi-pipe ${result.signal}: ${command}`;
	return `pi-pipe exit ${result.code ?? "?"}: ${command}`;
};

const shouldShowHeader = (result: CommandResult): boolean =>
	process.env.PI_PIPE_SHOW_HEADER === "1" ||
	result.code !== 0 ||
	Boolean(result.signal) ||
	result.timedOut ||
	result.truncated;

const formatOutput = (
	command: string,
	input: string,
	result: CommandResult,
): string => {
	const stdout = result.stdout.replace(/\s+$/, "");
	const stderr = result.stderr.replace(/\s+$/, "");

	if (!shouldShowHeader(result)) {
		if (stdout.length > 0 && stderr.length > 0) return `${stdout}\n\n${stderr}`;
		return stdout || stderr || "(no output)";
	}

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

	if (stdout.length > 0) sections.push("", "stdout:", stdout);
	if (stderr.length > 0) sections.push("", "stderr:", stderr);
	if (stdout.length === 0 && stderr.length === 0)
		sections.push("", "(no output)");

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

type PopupAttempt = {
	name: string;
	command: string;
	args: string[];
};

type PopupResult = {
	outputPath: string;
	shown: boolean;
	attempts: string[];
};

const buildCustomPopupAttempt = (
	outputPath: string,
	title: string,
): PopupAttempt | undefined => {
	const template = process.env.PI_PIPE_POPUP_CMD;
	if (!template) return undefined;

	const command = template
		.replaceAll("{file}", shellQuote(outputPath))
		.replaceAll("{title}", shellQuote(title));
	return { name: "custom", command: "sh", args: ["-lc", command] };
};

const buildCustomCommandPopupAttempt = (
	script: string,
	title: string,
): PopupAttempt | undefined => {
	const template = process.env.PI_PIPE_POPUP_CMD;
	if (!template?.includes("{command}")) return undefined;

	const command = template
		.replaceAll("{command}", shellQuote(script))
		.replaceAll("{title}", shellQuote(title));
	return { name: "custom", command: "sh", args: ["-lc", command] };
};

const nativePopupAttempts = (
	script: string,
	title: string,
	custom: PopupAttempt | undefined,
): PopupAttempt[] => {
	const attempts: PopupAttempt[] = [];
	if (custom) attempts.push(custom);

	if (process.env.TMUX) {
		attempts.push({
			name: "tmux",
			command: "tmux",
			args: [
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
		});
	}

	if (process.env.ZELLIJ) {
		attempts.push({
			name: "zellij",
			command: "zellij",
			args: [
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
		});
	}

	if (process.env.KITTY_WINDOW_ID) {
		const kittyArgs = [
			"@",
			"launch",
			"--type=overlay",
			"--cwd=current",
			"--title",
			title,
			"sh",
			"-lc",
			script,
		];
		attempts.push({
			name: "kitten",
			command: "kitten",
			args: kittyArgs,
		});
		attempts.push({
			name: "kitty",
			command: "kitty",
			args: kittyArgs,
		});
	}

	return attempts;
};

const popupAttempts = (outputPath: string, title: string): PopupAttempt[] =>
	nativePopupAttempts(
		nativePagerScript(outputPath),
		title,
		buildCustomPopupAttempt(outputPath, title),
	);

const commandPopupAttempts = (script: string, title: string): PopupAttempt[] =>
	nativePopupAttempts(
		script,
		title,
		buildCustomCommandPopupAttempt(script, title),
	);

const summarizePopupFailure = (
	attempt: PopupAttempt,
	code: number | undefined,
	stderr: string,
): string => {
	const details = stderr.trim() ? `: ${stderr.trim().split("\n")[0]}` : "";
	return `${attempt.name} exited ${code ?? "?"}${details}`;
};

const tryShowNativePopup = async (
	pi: ExtensionAPI,
	title: string,
	body: string,
): Promise<PopupResult> => {
	const dir = await mkdtemp(join(tmpdir(), "pi-pipe-"));
	const outputPath = join(dir, "output.txt");
	await writeFile(outputPath, body, "utf8");

	const safeTitle = truncateToWidth(title.replace(/[\r\n]/g, " "), 80, "…");
	const failures: string[] = [];
	const timeout = 60 * 60 * 1000;

	for (const attempt of popupAttempts(outputPath, safeTitle)) {
		const result = await pi.exec(attempt.command, attempt.args, { timeout });
		if (result.code === 0)
			return { outputPath, shown: true, attempts: failures };
		failures.push(summarizePopupFailure(attempt, result.code, result.stderr));
	}

	return { outputPath, shown: false, attempts: failures };
};

const commandWithInputFile = (command: string, inputPath: string): string => {
	const quotedInput = shellQuote(inputPath);
	if (command.includes("{input}") || command.includes("{file}")) {
		return command
			.replaceAll("{input}", quotedInput)
			.replaceAll("{file}", quotedInput);
	}

	return `${command} < ${quotedInput}`;
};

const tryRunNativeCommand = async (
	pi: ExtensionAPI,
	title: string,
	command: string,
	input: string,
	cwd: string,
): Promise<PopupResult> => {
	const dir = await mkdtemp(join(tmpdir(), "pi-pipe-"));
	const inputPath = join(dir, "input.md");
	await writeFile(inputPath, input, "utf8");

	const script = [
		`cd ${shellQuote(cwd)} || exit`,
		commandWithInputFile(command, inputPath),
	].join("\n");
	const safeTitle = truncateToWidth(title.replace(/[\r\n]/g, " "), 80, "…");
	const failures: string[] = [];
	const timeout = 60 * 60 * 1000;

	for (const attempt of commandPopupAttempts(script, safeTitle)) {
		const result = await pi.exec(attempt.command, attempt.args, { timeout });
		if (result.code === 0)
			return { outputPath: inputPath, shown: true, attempts: failures };
		failures.push(summarizePopupFailure(attempt, result.code, result.stderr));
	}

	return { outputPath: inputPath, shown: false, attempts: failures };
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
		(tui, theme, _keybindings, done) => {
			const overlay = new OutputOverlay(theme, title, body, done);
			return {
				render: (width: number) => overlay.render(width),
				invalidate: () => overlay.invalidate(),
				handleInput: (data: string) => {
					overlay.handleInput(data);
					tui.requestRender();
				},
			};
		},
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

const usageText = (): string =>
	[
		"Usage:",
		"  /pipe <command>",
		"  /pipe --overlay <command>",
		"  /pipe --hold <command>",
		"  /pipe --tty nvim {input}",
		"",
		"The last assistant text response is written to the command's stdin.",
		"In kitty, /pipe opens a kitten overlay by default. Use --overlay for pi's internal overlay.",
		"Use --tty for interactive terminal apps. {input} expands to a temp file containing the assistant text.",
		"Use `--` before commands that start with a dash.",
	].join("\n");

const handleTtyPipe = async (
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	options: PipeOptions,
	input: string,
): Promise<void> => {
	const title = `pi-pipe TUI: ${options.command}`;
	const popup = await tryRunNativeCommand(
		pi,
		title,
		options.command,
		input,
		ctx.cwd,
	);
	if (popup.shown) {
		if (ctx.hasUI)
			ctx.ui.notify(`pi-pipe TUI input: ${popup.outputPath}`, "info");
		return;
	}

	const body = [
		"Interactive TUI commands need a native terminal popup.",
		`Input was written to: ${popup.outputPath}`,
		"",
		"Try one of:",
		"- run inside tmux, zellij, or kitty",
		"- set PI_PIPE_POPUP_CMD with a {command} placeholder",
		"",
		"Example:",
		"  /pipe --tty nvim {input}",
	];
	if (popup.attempts.length > 0) {
		body.push(
			"",
			"native popup attempts:",
			...popup.attempts.map((attempt) => `- ${attempt}`),
		);
	}
	await showOverlay(ctx, "pi-pipe TUI unavailable", body.join("\n"));
};

const shouldLaunchKittenDirectly = (options: PipeOptions): boolean =>
	Boolean(process.env.KITTY_WINDOW_ID) &&
	(options.display === "native" || options.display === "auto");

const handleKittenPipe = async (
	ctx: ExtensionCommandContext,
	options: PipeOptions,
	input: string,
): Promise<boolean> => {
	if (!shouldLaunchKittenDirectly(options)) return false;
	if (ctx.hasUI) ctx.ui.notify(`Opening overlay: ${options.command}`, "info");

	const result = await runKittenOverlayCommand(
		options.command,
		input,
		ctx.cwd,
		options.timeoutMs,
		{ hold: options.hold },
	);
	if (result.code === 0 && !result.signal && !result.timedOut) return true;

	const holdArg = options.hold ? " --hold" : "";
	const body = formatOutput(
		`kitten @ launch --type=overlay --cwd=current${holdArg} sh -c 'cat <temp-input> | ${options.command}'`,
		input,
		result,
	);
	await showOverlay(ctx, "kitty overlay failed", body);
	return true;
};

const handleCapturedPipe = async (
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	options: PipeOptions,
	input: string,
): Promise<void> => {
	if (await handleKittenPipe(ctx, options, input)) return;

	if (ctx.hasUI) ctx.ui.notify(`Running: ${options.command}`, "info");
	const result = await runCommandWithInput(
		options.command,
		input,
		ctx.cwd,
		options.timeoutMs,
		options.maxOutputBytes,
	);
	let body = formatOutput(options.command, input, result);
	const title = titleFor(options.command, result);

	if (options.display === "native" || options.display === "auto") {
		const popup = await tryShowNativePopup(pi, title, body);
		if (popup.shown) {
			if (ctx.hasUI)
				ctx.ui.notify(`pi-pipe output: ${popup.outputPath}`, "info");
			return;
		}

		if (options.display === "native" && ctx.hasUI) {
			ctx.ui.notify(
				"No native popup was available; showing pi overlay instead",
				"warning",
			);
		}

		if (popup.attempts.length > 0) {
			body += [
				"",
				"native popup attempts:",
				...popup.attempts.map((attempt) => `- ${attempt}`),
			].join("\n");
		}
	}

	await showOverlay(ctx, title, body);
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
		await showOverlay(ctx, "pi-pipe usage", usageText());
		return;
	}

	const input = getLastAssistantText(ctx);
	if (!input) {
		if (ctx.hasUI)
			ctx.ui.notify("No previous assistant text response found", "warning");
		return;
	}

	if (await handleKittenPipe(ctx, options, input)) return;

	if (options.execution === "tty")
		return handleTtyPipe(pi, ctx, options, input);

	return handleCapturedPipe(pi, ctx, options, input);
};

export default function (pi: ExtensionAPI) {
	pi.registerCommand("pipe", {
		description:
			"Pipe the last assistant response into a shell command and show output in an overlay",
		handler: async (args, ctx) =>
			handlePipe(pi, args, ctx, defaultDisplayMode()),
	});
}
