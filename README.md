# PersonalProjects

Personal tools and the public pages they need.

This repo is **public** (GitHub Pages serves `docs/`). Never commit credentials. Each tool keeps its secrets outside the repo, and `.gitignore` blocks the common secret file names as a backstop.

## Layout

```
tools/<tool-name>/   one folder per tool: its own code, package.json, README
docs/<tool-name>/    public web pages a tool needs (served by GitHub Pages)
```

To add a tool: create `tools/<name>/` with a README covering setup and where it stores secrets, then add a row below.

## Tools

| Tool | What it does | Status |
| --- | --- | --- |
| [gmail-mcp](tools/gmail-mcp/) | Read-only MCP server: Claude searches 3 Gmail accounts | Setting up |
| [gateway](tools/gateway/) | One MCP endpoint in front of all my tools (Gmail, texts, future) | Planning notes only |
