---
name: mermaid
description: "Draw flowcharts, sequence diagrams, class/state/ER diagrams, Gantt charts, and architecture diagrams using Mermaid. Use whenever the user asks for a diagram, flowchart, 流程图, 时序图, 架构图, 甘特图, or wants a visual/illustration of a process, data structure, or timeline. Also use to render a Mermaid diagram to an image (SVG/PNG)."
---

# Mermaid Diagrams

Create diagrams as Mermaid source and render them as images when the user needs a file.

## Choose the right diagram type

| Need | Diagram type | Keyword |
|------|-------------|---------|
| Process / workflow / decision | `flowchart` / `graph` | 流程图, 流程 |
| Who-calls-whom over time | `sequenceDiagram` | 时序图, 调用 |
| OOP / modules / entities | `classDiagram` | 类图 |
| States / lifecycle | `stateDiagram-v2` | 状态图 |
| Data model / DB | `erDiagram` | ER 图 |
| Data / decision | `graph` with diamond nodes | |
| Project schedule | `gantt` | 甘特图, 排期 |
| Timeline | `timeline` | 时间线 |
| C4 / system | `flowchart` + subgraphs | 架构图 |
| Mind map | `mindmap` | 脑图 |
| Pie | `pie` | 饼图 |
| Git branches | `gitGraph` | 分支 |

## Rules that avoid broken diagrams

1. **Always** start the file with the exact diagram keyword on line 1.
2. **Node ids must be plain** `[a-z0-9_]`. Put human text inside labels: `A[User logs in]`, not `[User logs in]`.
3. **Quote labels with spaces or special chars**: `A["Step 1: parse"]`.
4. **No reserved words as ids** (end, subgraph, graph, direction, classDef, etc.).
5. **One direction per diagram** — set it near the top: `graph TD` (top-down) or `graph LR` (left-right).
6. Close every `subgraph` with `end`. Close every `classDef` block.
7. For CJK labels this is fine (Mermaid supports Unicode), but keep them inside `["..."]`.
8. Keep `gantt` `section` lines and `dateFormat` consistent.
9. For very large graphs, split into subgraphs to keep it readable.

## Minimal templates

### flowchart
```
graph TD
  A[Start] --> B{Valid input?}
  B -->|Yes| C[Process]
  B -->|No| D[Reject]
  C --> E[Done]
  D --> E
```

### sequenceDiagram
```
sequenceDiagram
  participant U as User
  participant S as Server
  U->>S: GET /api/x
  S-->>U: 200 JSON
  Note right of S: cache hit
```

### gantt
```
gantt
  dateFormat  YYYY-MM-DD
  section Dev
  Feature A :a1, 2026-01-01, 5d
  Feature B :after a1, 3d
```

## Render to an image (SVG / PNG)

Write the Mermaid to a file `diagram.mmd`, then render. If `mmdc` is not installed, install it on demand (one-time, via npx):

```bash
# Option A (preferred, no global install): use npx
npx -y @mermaid-js/mermaid-cli -i diagram.mmd -o diagram.svg

# PNG instead of SVG:
npx -y @mermaid-js/mermaid-cli -i diagram.mmd -o diagram.png -w 1600 -b white

# If npx install is too slow / offline, fall back to showing the .mmd source
# and rendering it in the chat artifact instead (see below).
```

Notes:
- First `npx` run downloads the CLI + headless browser; it can be slow and needs network. If it fails, the source is still correct — render it inline.
- For CJK text, add `-b white` and ensure the font is available; otherwise labels may fall back.

## Render inline in this app (no install needed)

Prefer this for quick visuals: emit a Mermaid artifact so the user can view/interact with it directly in the side panel. Wrap the Mermaid source in a mermaid artifact block (type "mermaid"). Use this when the user just wants to see the diagram, and only render to SVG/PNG when the user explicitly wants a file to download.

## Quick checklist before delivering

- [ ] First line is the exact diagram keyword
- [ ] No node id is a reserved word or contains spaces
- [ ] All labels with spaces/special chars are quoted
- [ ] Every subgraph / classDef is closed with `end`
- [ ] Syntax is valid (optionally lint with `npx @mermaid-js/mermaid-cli` parse, or render to confirm)
- [ ] If delivering a file, SVG for scalable / PNG for direct use
