# Session auto name

A port of `extensions/session/session-auto-name.ts`. After each answered run it asks a small model whether the session's
name still fits, and renames the session when it does not.

- It stores one line per session, its goal, and names the goal rather than the latest step. It reads every request of
  the conversation, not only the latest entries; file paths are left out, the project folder's name is sent as a hint.
  Titles are up to 60 characters, shaped `<product, PR or ticket>: <main work>`.
- A name you (or an agent, or another plugin) set stays: it renames only a session still named from its first message,
  or by this plugin.
- Subagents' conversations don't rename the session.
- Model: the OpenAI-compatible endpoint in `~/.pi/agent/session-auto-name.json` (`SESSION_AUTO_NAME_CONFIG` for another
  path), `{ "endpoint": "https://…/v1", "secret": "…" }`, the same file the extension reads.
- Switch it off for a place with "Disable here" on the "[Plugin] Session names" thing.

## Differences from the extension

- No fallback to another model when the endpoint fails: the name stays.
- No `/session-names` command and no Orca tab rename.
