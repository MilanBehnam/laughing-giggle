# Flow Canvas

A canvas where you place blocks and wire them together. Data flows from left to right:

| Block | What it does |
|---|---|
| **Input** | A text value that starts the flow. |
| **Web URL** | Fetches a web page or API when the flow runs and passes on the result: readable text, raw, or parsed JSON. Put `{{input}}` in the URL to insert an incoming value, or use POST to send the incoming value as the body. |
| **Function** | Your own JavaScript. Use `input` (the first incoming value), `inputs` (all incoming values, in wire order) or `byName["Block name"]` (an incoming value by the name of the block it came from) and `return` a result. `await` works too. |
| **AI Agent** | Sends whatever comes in to Claude with your instructions, and passes Claude's reply on. |
| **Memory** | Basic instructions for AI agents, like a tone or facts about your business. Wire it into AI Agent blocks and they follow it as background rules, not as input. Tick *Apply to every AI agent* to cover all agents without wires. |
| **Output** | Shows the final result. |

Any block's output can go to any number of other blocks, and a block can take several inputs. When you press **▶ Run flow**, each block starts as soon as the blocks feeding it have finished, so separate branches run at the same time.

## Run it

You need Node.js 18+ and [Claude Code](https://code.claude.com) installed and signed in. There's no API key and nothing to `npm install`.

```bash
claude            # once: sign in with /login, then exit
npm start         # then open http://localhost:3000
```

AI Agent blocks run `claude -p` on your machine, using your Claude account. Each call has no tools (text in, text out), loads no MCP servers and isn't saved to your session history.

Optional settings (environment variables):

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | Port for the web page |
| `CLAUDE_MODEL` | CLI default | Model for agent blocks, e.g. `opus` or `sonnet` |
| `CLAUDE_BIN` | `claude` | Path to the claude command, if it isn't on your PATH |
| `AGENT_TIMEOUT_MS` | `300000` | Stop an agent call after this long |

The server only listens on `localhost`, because it runs Claude on your account.

## Using the canvas

- **Connect:** drag from a block's right dot onto another block.
- **Name:** click a block's name (or double-click its header) and type. Press Enter when done.
- **Move:** drag a block by its header. Drag empty space to pan; scroll to zoom.
- **Add:** use the toolbar, or double-click empty space.
- **Delete:** click a block or a wire, then press Delete (or use the × on a block).
- Your canvas saves in the browser automatically. **Export** and **Import** save and load it as a JSON file.
