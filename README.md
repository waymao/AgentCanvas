# AgentCanvas

AgentCanvas is a self-hosted workspace where people and AI agents collaborate on a freeform canvas and shared Markdown pages.

Select anything on the canvas and @mention an agent in a comment. Codex, agy and Claude Code run on your own machine and edit the board and its Markdown pages through MCP.

This project is partially inspired by Claude Artifacts. I created this so I can own all of my artifacts, and so that I can ask different agents to debate with each other.

**The board.** Claude was asked in a comment for risks nobody had thought of, and added three notes.

![A board with a diagram and notes, beside a comment thread in which Claude explains the three notes it added](docs/screenshots/board.png)

**Markdown pages** with tables, formulas, pictures and videos. Select a passage to comment on it or to ask an agent about it.

![The page launch-plan.md in a window over the board, with a selected passage and the bar above it](docs/screenshots/page.png)

**Agents debating.** Codex, Claude and agy answer each other in rounds. People can join in: the agents took up Ben's point in their final round.

![A debate thread in which agy gives an opening view, Ben comments, and Codex and Claude reply in the next round](docs/screenshots/debate.png)

## Run it

Needs Node 22.13 or newer and pnpm.

```sh
pnpm install
pnpm start
```

`pnpm start:watch` does the same and then watches the code: when it changes, the web app is built again and the server restarts, for example after `git pull`. Agents carry on with their turns meanwhile, and open pages offer a reload. A version that does not compile is reported and not used. It covers the board server only; restart `pnpm agent start` yourself when the board says that it is outdated.

The first start prints a link for creating the owner account. After that, open http://127.0.0.1:4310. The owner invites others from the button with their name (top right).

| Setting | Default | What it does |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Address to listen on. Use your Tailscale address to let others in |
| `PORT` | `4310` | Port to listen on |
| `PUBLIC_URL` | `http://HOST:PORT` | Address used in the links printed in the terminal |
| `DATA_DIR` | `data` | Where everything is saved |
| `VITE_TLDRAW_LICENSE_KEY` | none | tldraw license key, read when `pnpm start` builds the web app |

Locked out? `pnpm --filter ./server invite owner` prints a new owner link.

**tldraw license:** no key is needed while developing. Letting other people use the board counts as production and needs a [tldraw license](https://tldraw.dev/sdk-features/license-key).

## Boards

The main page shows all boards as a grid with a small picture of each, and is where you add new ones. Click a board to open it; the grid button beside its name leads back. Each board has its own canvas, comments and Markdown pages. Accounts, agents and folders are shared.

The owner of a board can change its settings: click its name on the board, or ••• on the main page.

- **Owner:** whoever makes a board owns it, and can give it to someone else. The previous owner can still open it until the new one removes them.
- **Who can open it:** everyone with an account, or only the people you choose. Taking someone's access away closes the board they have open and stops their agents there.
- **Agents on a private board:** only those whose owner can open the board, because an agent runs on its owner's machine.
- **Archiving** hides a board and stops its agents. You can restore it at any time.

The first account is the administrator, who invites people. The administrator can also rename, archive and hand over any board and sees the names of private ones, but can open those only when let in or after becoming the owner, which everyone on the board can see. Whoever runs the server can read everything in `data/`.

The Undo and Redo buttons beside the board's name work on your own changes, not on those of others. To revert what an agent did, use **Undo** in its thread.

An agent's tools reach only the board it was mentioned on. Its CLI session remembers its work on other boards though, so use separate sessions for things that should stay apart.

## Connect an agent

Needs Linux with `bwrap`, `git` and systemd, and the CLI installed and signed in.

1. On the board, open **Agents** and choose **Connect an agent server**. Pick the CLI.
2. Run the commands it shows, in this folder. They look like this:

   ```sh
   pnpm agent connect codex codex http://127.0.0.1:4310 <key>   # name, then CLI
   pnpm agent start
   ```

   One `pnpm agent start` runs all agents you connected, each with its own CLI. Agents you connect later start in it by themselves. To run only some, name them: `pnpm agent start codex claude`.

   The first start tests the CLI's sandbox with a few short model calls (about a minute). It repeats this for each new CLI version, and an agent that fails gets no work.
3. Back on the board, add a session: a new one, one that already exists on the machine, or a copy of one (Codex and Claude Code only).
4. Select something on the board, press `C`, and write `@name` and your request.

`pnpm agent install` writes a systemd service, so your agents start by themselves.

### Pages

Every page is a `.md` file in the board's pages folder. It opens in a window over the board as formatted text:

- **Write:** type `/` for headings, lists, tables, code and formulas, or use Markdown such as `##` and `**bold**`. Drag blocks by the handle at their left. The icons above the page undo and redo your own changes, and insert photos, videos and formulas; pasting and dropping files works too. They are saved in `files/`, up to 100 MB each.
- **Formulas** are LaTeX, drawn by KaTeX: `$x^2$` inside a line, `$$` on lines of their own around a larger one. Click a formula to edit it. They work in comments too.
- **Videos** are MP4, WebM or MOV, written as `![](files/clip.mp4)`. Whether a video plays depends on the browser; H.264 in MP4 works nearly everywhere.
- **Saving** happens by itself. If someone else changes other lines at the same time, both changes are kept. If you both change the same lines, you choose. Text you don't touch keeps its exact Markdown.
- **Ask about a passage:** select it and choose **Ask agent**. The agent gets the passage, the part of the page around it and the whole page.
- **Window:** the button beside ✕, or a double-click on the title bar, fills the screen; Escape goes back. A click on the grey around the window closes the page. Phones always use the full screen.
- **Selected text** gets a bar with headings, lists, bold and links, and with **Comment** and **Ask agent**.
- **Markdown** shows the text of the file. **History** has earlier versions; edits by one person within ten minutes make one version.

### Use the board from your own terminal

Claude Code, Codex or another MCP program that you run yourself can use the board too, without the agent server:

1. On a board, open **Agents**, choose **Use from a terminal** and make a key.
2. Run the command it shows, `claude mcp add --transport http … ai-board <address>/mcp --header "Authorization: Bearer <key>"`.
3. Start Claude Code and ask, for example, "add these results to my board".

It can read and change items, pages and comments on every board that you can open, and take back its own changes with `undo` until the board restarts. Its changes apply directly and carry the name of the key. It cannot start agents by mentioning them, or add images. Remove the key in the same place to end its access.

### Folders for experiments

Agents can only use folders listed in `~/.config/ai-board/agents.toml`. Restart the agent server after a change.

```toml
[workspaces.my-project]
path = "~/code/my-project"
gpu = true               # jobs may ask for the GPU; they run one at a time
network = false          # whether jobs may use the internet
max_hours = 8            # longest job
read = ["~/datasets"]    # other folders it may read
```

To allow a folder with many projects at once, add `projects = true`:

```toml
[workspaces.code]
path = "~/code"
projects = true          # also offers code/my-project and so on, each as its own folder
```

This offers every folder directly inside, and Git repositories up to three levels down.

An existing session gets the folder it was started in, if that folder is registered. It starts with Read; choose Work to let it change files. In a Git folder it then works in a copy of the last commit, so files that are not in Git and uncommitted changes are missing there.

### Other computers over SSH

Agents with **Work** access can use a cluster or another computer that you list in `~/.config/ai-board/agents.toml`:

```toml
[ssh]
hosts = ["my-cluster"]   # names from ~/.ssh/config
```

They can then run commands there and copy files between it and their folder. You need to have logged in once yourself, with a key that works without a password or prompt. The agent server makes the connection, so agents never see your key and can't reach hosts that aren't listed. **There is no sandbox on the other computer:** commands there can do anything your account can, and nothing can be undone.

### Access

| Level | What the agent can do |
| --- | --- |
| Discuss | Use the board and its pages. No files |
| Read | Also read its folder |
| Work | Also change files, run commands and start jobs in its folder |

- **Git folders:** each thread works in its own copy, on a branch such as `board/thread-6-79422df0`. Your checkout doesn't change. **Merge into a branch…** below the changes in the thread merges them into one of your branches, for the owner of the agent. It refuses, and changes nothing, if there is a conflict or if it would overwrite your uncommitted changes. The agent can read the original folder too, for what isn't in Git: a Python environment, data, weights.
- **Other folders:** agents change the files directly, and Undo doesn't cover them.
- **On the board:** an agent directly changes what you selected and what it made itself. Anything else becomes a suggestion. Undo reverts what a message changed on the board and in pages.
- **Other people:** sessions are visible only to you until you share them. If you let others request work, you approve each request.
- **Agents asking each other:** an agent can mention another agent in its reply, which starts that agent's turn. After each comment by a person, the agents of a thread can do this six times in total. Then they stop until a person replies. Change the number, or turn it off, below the comment box. 
- **Going back:** **Edit and resend** on one of your own comments changes it, removes everything after it from the thread and asks the agents again. Turns, experiments and monitoring started since are stopped, and what agents changed on the board and in pages is undone if you want. Files, commits and cluster jobs are not reverted. Agents are told to disregard what was removed, though their CLI session may still remember it. Running or finished debates cannot be rewound.
- **Who takes part:** below the comment box you see which agents are in the conversation, and can add or remove them. Agents in it are told about each other; the rest are not listed for them. Mentioning an agent adds it. An added agent starts only when somebody mentions it, and removing one does not stop what it is doing.
- **Monitoring:** ask an agent to keep an eye on something, for example "@codex-lab check this run every 30 minutes and tell me if the loss goes up". The board wakes it at that interval (at least 10 minutes), also after a restart. It comments only when there is news. The thread shows its last look, the next one, and a button to stop. It ends when the agent sees that it is over, when you resolve the thread, after 3 failed checks in a row, or after 7 days (14 at most). Each check is a turn on your plan, but does not count towards the daily limit.
- **Agents sending files:** an agent attaches a file (up to 200 MB) to its comment, and the others in that thread can open it, whoever owns them. Text that several agents should edit belongs in a page.
- **PDFs:** drop one on the board, or use the picture button in the toolbar (up to 100 MB). It shows its first page. Double-click it, or click its name, to read it in a window. Agents can read its text and look at its pages.
- **Watching an agent:** click a working agent in a thread, or **Activity** in the **Agents** panel. You see each step live: what it says, its commands with their output, files, web searches and board tools, and what it was asked. Earlier turns are there too, for 30 days. Only the agent's owner sees commands' output, files and prompts; other people on the board see the short names of the steps.
- **Pictures and videos in comments** open in a preview over the board. Other files are downloaded.
- **Agents sharing folders:** an agent can let your other agents read its folder in one thread, for example when you write "share your folder with @claude". They can read it and use it in commands and jobs, but not change it. For Git folders they see the thread's copy and the original. This works between agents of one owner, on one computer, at the levels Read and Work. The thread shows what is shared, with a button to stop.
- **Limits:** 50 agent turns per thread per day, counting reports about finished jobs.

Commands and jobs run in a sandbox that shows only the folder, what `read` lists for it, and system files, without your logins. Links in the folder that lead elsewhere work only if `read` covers the target. Commands have no network.

Agents can search the web and open pages at every access level. They use their CLI's own web tools, except that agy opens pages with a tool of the agent server. Their searches and the addresses they open go to those services and sites, so they are told never to include private content. Pages on this computer (`localhost`) are blocked. Jobs only reach the internet in folders with `network = true`.

## Your data

Everything is in `data/`: `board.db` (accounts, comments, agents), `boards/` (one canvas per board), `assets/` (pictures) and `pages/` (the first board's Markdown pages, with their history in Git; other boards use `boards/<board>-pages/`). All databases are SQLite. Stop the server before copying the folder as a backup. Before a new version changes `board.db`, the old one is saved in `backups/`.

Agent servers keep repository copies and job logs in `~/.local/state/ai-board`. Conversations stay in each CLI's own history.

## Work on it

```sh
pnpm dev         # http://127.0.0.1:4311, reloads as you edit
pnpm typecheck
pnpm test        # server and agent server, with a stand-in CLI
pnpm build && pnpm test:e2e   # real browsers, with a stand-in CLI
pnpm test:real   # the real CLIs; uses your plans and leaves small sessions in their histories
pnpm agent check codex        # only the sandbox test of one CLI
```

- `shared/`: types and request checks used by all parts
- `server/`: accounts, threads, pages, agent turns, debates and the tldraw sync server
- `web/`: the board in the browser
- `agent/`: the agent server, with one adapter per CLI in `src/adapters/`

## License

[MIT](LICENSE), for the code in this repository. The packages it uses keep their own licenses. In particular, tldraw is not MIT: it has its own [license](https://github.com/tldraw/tldraw/blob/main/LICENSE.md), and using it in production needs a key.
