# Flow Canvas

A canvas where you place blocks and wire them together. Data flows from left to right:

| Block | What it does |
|---|---|
| **Input** | Where data comes in. Pick a source: **Text** (type it), **Web URL** (fetches a page or API when the flow runs: readable text, raw, or parsed JSON; a link to a PDF gives its text), or **PDF document** (choose a file, or drop PDFs onto the canvas). For Web URL, put `{{input}}` in the address to insert an incoming value, leave the address empty to use the incoming value as the URL, or use POST to send the incoming value as the body. |
| **Function** | Your own JavaScript. Use `input` (the first incoming value), `inputs` (all incoming values, in wire order) or `byName["Block name"]` (an incoming value by the name of the block it came from) and `return` a result. `await` works too. |
| **AI Agent** | Sends whatever comes in to Claude with your instructions, and passes Claude's reply on. Pick an **Answer format**: **Free text**; **Fields**, where you list the exact fields the answer must have, one per line as `name: type - description` (types: `text`, `number`, `yes/no`, options like `Junior \| Medior \| Senior`, or a list written as `[]` or `list` (text), `number[]`, `list of yes/no` or `[A \| B \| C]`), and the next blocks get structured data (`input.level` in a Function; PDF forms fill fields with the same names); or **One choice from a list**, where the answer is always exactly one of your choices. Wired to a PDF Output with a form template, the agent can copy that template's fields with one click. |
| **MCP** | Works with another app (Google Docs, Notion, GitHub, …) through an MCP server. Pick the app, tick the **tools it may use** (reading tools are ticked by default; tools that can change things are labeled and start unticked), and say what to do, e.g. *"Read the Google Doc https://… and return its full text"* or *"In the Google Doc https://…, replace the Summary section with the incoming text."* Reading returns the content; changes return a summary of what changed, plus which tools were used. Has the same Answer format options as AI Agent. |
| **Feedback** | Pauses the flow so you can judge what came in, and **learns from it**. Every list in the incoming data shows up item by item: keep or drop each one, tap 💬 to say why ("I never used Kotlin"), and add overall feedback if you like. **Continue** sends on only the kept items, plus your comments as `feedback`. Claude then turns your feedback into short **lessons** ("Never suggest Kotlin; I have never used it"), shown in the block, where you can edit, delete or add them. From then on, every AI Agent and MCP block connected to the Feedback block (before or after it) follows those lessons, so the same mistakes stop coming back. Items you dropped last time start unticked. Choose *Every AI block in the flow* to share the lessons more widely, or *Nowhere* to pause them. Lessons are saved with the flow, so **Export** keeps them. Old **Review** blocks turn into Feedback blocks automatically. |
| **Memory** | Basic instructions for AI agents, like a tone or facts about your business. Wire it into AI Agent blocks and they follow it as background rules, not as input. Tick *Apply to every AI agent* to cover all agents without wires. |
| **Output** | Shows the final result, or **saves it as a PDF**. Give a PDF output a **template PDF** to keep your own design: if the template has fillable form fields, they're filled in by name (send a JSON object with the field names, or wire in blocks named after the fields); if it doesn't (a letterhead, a branded page), its pages stay as the background and the text is written inside the margins you set, flowing onto more pages. Markdown `#` headings and `-` bullets are formatted. |

Any block's output can go to any number of other blocks, and a block can take several inputs. When an AI Agent or MCP block has several inputs, each one is labeled with the name of the block it came from, so instructions can say e.g. *"the items I kept in \"My feedback\""*. When you press **▶ Run flow**, each block starts as soon as the blocks feeding it have finished, so separate branches run at the same time.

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

**Connecting apps (MCP)**

MCP blocks use the MCP servers you've set up in Claude Code, plus an optional `mcp.json` in this folder.

- Add a server for all your projects: `claude mcp add --scope user <name> …` (see `claude mcp add --help`). Servers added with the default local scope only show up when added from inside this app's folder.
- Connectors you've connected on claude.ai (for example Google Drive or Docs) can show up too, when you're signed in to Claude Code with the same account. Check with `claude mcp list`.
- If a server needs signing in, run `claude mcp login "<name>"` (or `/mcp` inside `claude`).
- Or list servers only for this app in `mcp.json` here (same format as Claude Code's `.mcp.json`: `{"mcpServers": {"name": {...}}}`). It's git-ignored because it can contain keys.
- Click ↻ in an MCP block to reload the list after adding or signing in.

For Google Docs: connect a Google Docs connector or MCP server you trust. Then the flow *MCP: read doc → AI Agent: rewrite → MCP: update doc* reads a document, changes it with Claude, and writes it back. The edit block needs its editing tool ticked (for example a replace or update tool).

An MCP block can only use the tools ticked on it; anything else is refused, and the block shows what was used. Before ticking a tool that can change things, check that the block's instructions only touch what you intend.

**PDF tips**
- To make a template with fillable fields, add form fields to your PDF in Adobe Acrobat, LibreOffice (export as PDF with "Create PDF form") or a similar editor, and give each field a clear name like `name` or `summary`.
- For a letterhead template, use the margin settings to keep the text clear of your header and footer. "Page 1 top margin" lets the first page leave room for a bigger header.
- Text that runs right to left (Persian, Arabic, Hebrew) isn't laid out correctly yet.

## Ready-made pipeline: job application

`examples/job-application.json` turns a job description into a tailored resume and a cover letter, with you choosing what goes in:

1. Click **Import** and pick `examples/job-application.json`.
2. In **My resume**, choose your resume PDF. In **Job description**, paste the text (or switch Source to Web URL or PDF document).
3. Press **▶ Run flow**. **Extract key values** pulls out the job title, company, must-haves, nice-to-haves, keywords, responsibilities, what your resume is missing, and suggested resume bullets.
4. The flow stops at **My feedback**. Keep or drop each item, tap 💬 to say why (for example *"I never used Kotlin"*), add overall feedback if you like, and press **Continue**. The block learns from this: next time, the extractor and writers follow the lessons it learned, so the same unwanted suggestions stop coming back.
5. **Update resume** and **Write cover letter** run side by side and save `resume.pdf` and `cover-letter.pdf`. Give either Output a template PDF to use your own design.

**Resume in Google Docs instead?** Import `examples/job-application-google-doc.json`. It reads your resume from a Google Doc and, after you pick, **edits that Google Doc directly** through MCP (adding the picked bullets and keywords without deleting anything), then shows a list of what it changed. The cover letter is still saved as a PDF.

1. Set up a Google Docs MCP server first (see **Connecting apps (MCP)** under "Run it"). After import, the MCP blocks pick an app with "Google", "Docs" or "Drive" in its name. **My resume** gets the reading tools, and **Update resume in Google Doc** gets all tools. Check both blocks and change the app or tools if needed.
2. Make a copy of your resume in Google Docs for this job (File → Make a copy) and paste the copy's link into **Resume Google Doc**. That way your original stays untouched.
3. Paste the job description, press **▶ Run flow**, give your feedback and press **Continue**.

The **Ground rules** memory tells every agent never to invent experience, so everything comes from your resume. Edit it to add your own preferences.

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
