# pi-pipe

A small [pi coding agent](https://pi.dev) package that adds slash commands for piping the last assistant response into any shell command and viewing the result without leaving pi.

## What it adds

- `/pipe <command>` — runs `<command>` with the last assistant text response on `stdin`, then displays stdout/stderr in a pi overlay.
- `/pipe-popup <command>` — same input behavior, but first tries a native terminal popup for tmux, zellij, or kitty; if none is available it falls back to the pi overlay.

The pi overlay path is terminal-agnostic and works in kitty, Ghostty, tmux, zellij, WezTerm, iTerm2, and ordinary terminal emulators because it uses pi's own TUI overlay API.

## Install/use locally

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
/pipe-popup glow -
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
/pipe --timeout=30000 <command>
/pipe --max-output-bytes=2097152 <command>
```

Environment defaults:

- `PI_PIPE_DISPLAY=overlay|native|auto` (default: `overlay` for `/pipe`, `auto` for `/pipe-popup`)
- `PI_PIPE_TIMEOUT_MS=120000`
- `PI_PIPE_MAX_OUTPUT_BYTES=1048576`
- `PI_PIPE_OVERLAY_LINES=24`

## Native popup support

`/pipe-popup` currently tries, in order:

1. `tmux display-popup` when `$TMUX` is set
2. `zellij run --floating` when `$ZELLIJ` is set
3. `kitty @ launch --type=overlay` when `$KITTY_WINDOW_ID` is set
4. pi's internal overlay fallback

Ghostty does not currently expose a universal external popup command, so Ghostty uses the pi overlay fallback.

## Security note

The command is executed by your shell in pi's current working directory. Treat `/pipe` like running a normal shell command with the assistant response piped to stdin.
