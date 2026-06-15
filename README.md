# pi-pipe

A small [pi coding agent](https://pi.dev) package that adds a slash command for piping the last assistant response into any shell command and viewing the result without leaving pi.

> [!WARNING]
> This is pure slop. I wouldn't recommend using it.

## What it adds

- `/pipe <command>` — pipes the last assistant text response into `<command>` and displays it without leaving pi.
- In kitty, `/pipe` opens `kitten @ launch --type=overlay --cwd=current sh -c 'cat <temp-input> | <command>'` by default.
- Use `/pipe --overlay <command>` to force pi's internal overlay, or `/pipe --hold <command>` to pass `--hold` to kitty.

The pi overlay path is terminal-agnostic and works in kitty, Ghostty, tmux, zellij, WezTerm, iTerm2, and ordinary terminal emulators because it uses pi's own TUI overlay API.

## Install

Install directly from GitHub:

```bash
pi install https://github.com/BrettBedarf/pi-pipe
```

For project-local installation:

```bash
pi install -l https://github.com/BrettBedarf/pi-pipe
```

### Install/use locally (for development)

From this repository:

```bash
pi -e ./extensions/pi-pipe.ts
```

Or install it as a local pi package:

```bash
pi install ./path/to/pi-pipe
```

For project-local installation:

```bash
pi install -l ./path/to/pi-pipe
```

## Examples

Render the last response with `glow`:

```text
/pipe glow -
```

Turn Markdown into plain text:

```text
/pipe pandoc -f markdown -t plain
```

Extract fenced TypeScript blocks:

```text
/pipe awk '/```ts/{p=1;next}/```/{p=0}p'
```

Prefer a native terminal popup when supported:

```text
/pipe glow -
```

In kitty, the response is written to a temp file and launched through a shell like:

```bash
kitten @ launch --type=overlay --cwd=current sh -c 'cat /tmp/pi-pipe-*/input.md | glow -'
```

Open the last response in an interactive TUI:

```text
/pipe nvim -
```

Commands that begin with a dash need `--` before the command:

```text
/pipe -- --helpful-command
```

## Options

Leading options are parsed before the shell command:

```text
/pipe --native <command>
/pipe --auto <command>
/pipe --overlay <command>
/pipe --display=native <command>
/pipe --tty <command>
/pipe --interactive <command>
/pipe --hold <command>
/pipe --timeout=30000 <command>
/pipe --max-output-bytes=2097152 <command>
```

Environment defaults:

- `PI_PIPE_DISPLAY=overlay|native|auto` (default: `auto`)
- `PI_PIPE_TIMEOUT_MS=120000`
- `PI_PIPE_MAX_OUTPUT_BYTES=1048576`
- `PI_PIPE_OVERLAY_LINES=24`
- `PI_PIPE_SHOW_HEADER=1` always include command/input/exit metadata. By default that metadata is shown only for failures, timeouts, signals, or truncation.
- `PI_PIPE_POPUP_CMD` custom native popup launcher with `{file}` and `{title}` placeholders for output popups, or a `{command}` placeholder for `--tty`

## Native popup support

`/pipe` currently tries, in order:

1. `PI_PIPE_POPUP_CMD` when set
2. `tmux display-popup` when `$TMUX` is set
3. `zellij run --floating` when `$ZELLIJ` is set
4. `kitten @ launch --type=overlay --cwd=current sh -c 'cat <temp-input> | <command>'` when `$KITTY_WINDOW_ID` is set (`--hold` is only added when passed to `/pipe`)
5. pi's internal overlay fallback

`PI_PIPE_POPUP_CMD` is useful for setups that need a custom launcher. The command is run through `sh -lc`; `{file}`, `{command}`, and `{title}` placeholders are shell-quoted automatically. Examples:

```bash
export PI_PIPE_POPUP_CMD='tmux display-popup -E -w 90% -h 80% -T {title} "less -R {file}"'
export PI_PIPE_POPUP_CMD='tmux display-popup -E -w 90% -h 80% -T {title} {command}'
```

Ghostty does not currently expose a universal external popup command, so Ghostty uses the pi overlay fallback unless you provide `PI_PIPE_POPUP_CMD`.

## Security note

The command is executed by your shell in pi's current working directory. Treat `/pipe` like running a normal shell command with the assistant response piped to stdin.
