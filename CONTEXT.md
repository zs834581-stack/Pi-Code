# Pi Web

Pi Web hosts coding-agent sessions for user-selected projects while keeping the web server's runtime concerns separate from project work.

## Language

**Host Runtime Environment**:
The environment owned by the Pi Web server and its framework runtime.
_Avoid_: Project environment, shell environment

**Project Command Environment**:
The environment presented to a command that Pi Web runs on behalf of a user-selected project.
_Avoid_: Host environment, inherited environment

**Built-in Project Shell**:
A shell entry point owned and operated by Pi Web for commands associated with a project.
_Avoid_: Extension shell, arbitrary child process

## Recursive self-improvement (fork layer)

This fork adds an RSI (recursive self-improvement) subsystem that lets the coding agent improve itself from its own sessions. It extracts experiences into `~/.pi/agent/rsi/experience.jsonl`, injects the most relevant ones into the system prompt of future sessions, and can propose self-modifications via `/rsi-improve` (replay + gate + evals + promote). The engine is vendored under `lib/pi-rsi/` (fork relationship tracked in `UPSTREAM.md`) with fork glue in `lib/rsi-*.ts`; the design intent is in `docs/superpowers/specs/2026-10-27-pi-rsi-desktop-integration-design.md`, the as-built notes in [docs/agents/rsi.md](docs/agents/rsi.md), and the remaining work in [docs/agents/rsi-roadmap.md](docs/agents/rsi-roadmap.md).
