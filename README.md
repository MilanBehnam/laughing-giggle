# Flow Canvas

A canvas where you place blocks and wire them together. Data flows from left to right:

| Block | What it does |
|---|---|
| **Input** | A text value that starts the flow. |
| **Function** | Your own JavaScript. Use `input` (the first incoming value) or `inputs` (all incoming values, in wire order) and `return` a result. `await` works too. |
| **AI Agent** | Sends whatever comes in to Claude with your instructions, and passes Claude's reply on. |
| **Output** | Shows the final result. |

Any block's output can go to any number of other blocks, and a block can take several inputs. When you press **▶ Run flow**, each block starts as soon as the blocks feeding it have finished, so separate branches run at the same time.

## Run it

```bash
npm install
ant auth login        # or: export ANTHROPIC_API_KEY=sk-ant-...
npm start             # then open http://localhost:3000
```

Only the AI Agent blocks need Claude credentials. Input, Function and Output blocks work without them.

> If Claude Code warns that its own `/login` is expiring, run `/login` there first. Otherwise Claude Code could switch to the `ant auth login` sign-in.

## Using the canvas

- **Connect:** drag from a block's right dot onto another block.
- **Move:** drag a block by its header. Drag empty space to pan; scroll to zoom.
- **Add:** use the toolbar, or double-click empty space.
- **Delete:** click a block or a wire, then press Delete (or use the × on a block).
- Your canvas saves in the browser automatically. **Export** and **Import** save and load it as a JSON file.

AI Agent blocks use the `claude-opus-5-5` model. The model and the request settings are in `server.js`.
