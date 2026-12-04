# Flow Canvas

A canvas where you place blocks and wire them together. Data flows from left to right:

| Block | What it does |
|---|---|
| **Input** | Where data comes in. Pick a source: **Text** (type it), **Web URL** (fetches a page or API when the flow runs: readable text, raw, or parsed JSON; a link to a PDF gives its text), or **PDF document** (choose a file, or drop PDFs onto the canvas). For Web URL, put `{{input}}` in the address to insert an incoming value, leave the address empty to use the incoming value as the URL, or use POST to send the incoming value as the body. |
| **Function** | Your own JavaScript. Use `input` (the first incoming value), `inputs` (all incoming values, in wire order) or `byName["Block name"]` (an incoming value by the name of the block it came from) and `return` a result. `await` works too. |
| **AI Agent** | Sends whatever comes in to Claude with your instructions, and passes Claude's reply on. Pick an **Answer format**: **Free text**; **Fields**, where you list the exact fields the answer must have, one per line as `name: type - description` (types: `text`, `number`, `yes/no`, options like `Junior \| Medior \| Senior`, or a list written as `[]` or `list` (text), `number[]`, `list of yes/no` or `[A \| B \| C]`), and the next blocks get structured data (`input.level` in a Function; PDF forms fill fields with the same names); or **One choice from a list**, where the answer is always exactly one of your choices. Wired to a PDF Output with a form template, the agent can copy that template's fields with one click. |
| **Memory** | Basic instructions for AI agents, like a tone or facts about your business. Wire it into AI Agent blocks and they follow it as background rules, not as input. Tick *Apply to every AI agent* to cover all agents without wires. |
| **Output** | Shows the final result, or **saves it as a PDF**. Give a PDF output a **template PDF** to keep your own design: if the template has fillable form fields, they're filled in by name (send a JSON object with the field names, or wire in blocks named after the fields); if it doesn't (a letterhead, a branded page), its pages stay as the background and the text is written inside the margins you set, flowing onto more pages. Markdown `#` headings and `-` bullets are formatted. |

Any block's output can go to any number of other blocks, and a block can take several inputs. When you press **▶ Run flow**, each block starts as soon as the blocks feeding it have finished, so separate branches run at the same time.

## Run it

You need Node.js 22.13+ and [Claude Code](https://code.claude.com) installed and signed in. There's no API key.

```bash
npm install       # once (installs the PDF reader)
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

Templates and generated PDFs are kept on your computer in the `data/` folder (set `FLOW_DATA_DIR` to use another folder). Each run saves a new PDF there, so nothing gets overwritten.

**PDF tips**
- To make a template with fillable fields, add form fields to your PDF in Adobe Acrobat, LibreOffice (export as PDF with "Create PDF form") or a similar editor, and give each field a clear name like `name` or `summary`.
- For a letterhead template, use the margin settings to keep the text clear of your header and footer. "Page 1 top margin" lets the first page leave room for a bigger header.
- Text that runs right to left (Persian, Arabic, Hebrew) isn't laid out correctly yet.

## Using the canvas

- **Connect:** drag from a block's right dot onto another block.
- **Name:** click a block's name (or double-click its header) and type. Press Enter when done.
- **Move:** drag a block by its header. Drag empty space to pan; scroll to zoom.
- **Right-click** anything for options:
  - **Empty canvas:** add any block right there, run the flow, or fit the view.
  - **A block:** rename, duplicate (Ctrl/Cmd+D), run just that block and what feeds it, change an Input's source, copy its result, disconnect it, or delete it.
  - **A wire:** delete it.
- **Add:** use the toolbar, right-click or double-click empty space, or drop PDF files onto the canvas.
- **Delete:** click a block or a wire, then press Delete (or use the × on a block).
- Your canvas saves in the browser automatically. **Export** and **Import** save and load it as a JSON file.
