# OpenCLI

A coding agent for your terminal. One interface, any model underneath: Codex with your ChatGPT account, Claude Code, OpenRouter, OpenCode, NVIDIA, an Anthropic or OpenAI key, and local models.

![OpenCLI logo](assets/logo.png)

## Install on a Mac

Paste this into Terminal. You don't need npm, Node.js, Homebrew or an administrator password:

```bash
curl -fsSL https://github.com/C4XYtoDEV/opencli/releases/latest/download/opencli-mac.sh | bash
```

Then open a new Terminal window and type `open`.

- It needs macOS 13.5 or newer, on Apple silicon or Intel.
- The installer downloads Node.js from nodejs.org (about 50 MB), verifies its checksum and keeps it in `~/.local/share/opencli`, separate from anything else you have.
- The command goes to `~/.local/bin/opencli`, and a marked `OpenCLI` block is added to `~/.zshrc`.
- To update, run the same command again.

To uninstall, which keeps your settings, keys and conversations in `~/.opencli`:

```bash
curl -fsSL https://github.com/C4XYtoDEV/opencli/releases/latest/download/opencli-mac.sh | bash -s -- --uninstall
```

## Install on Windows

You need [Node.js](https://nodejs.org) 20 or newer. This works from any folder, and also updates:

```powershell
npm install -g https://github.com/C4XYtoDEV/opencli/archive/refs/heads/main.tar.gz
```

To uninstall: `npm uninstall -g opencli`.

## Start

Open any terminal and type:

```powershell
open
```

OpenCLI works in the folder you start it in. `opencli` does the same thing. On a Mac, a bare `open` starts OpenCLI, while `open` with anything after it (`open file.pdf`) is still the system's own command, so pass options through `opencli`, for example `opencli --continue`.

On the first start you choose a language (English, Polski, Українська) and then see what you can connect. You can change the language later with `/language`.

## Connect a model

Type `/connect` and pick from the list. You can also just paste an API key into the message box: OpenCLI works out whose it is, checks it and shows the models. If a key could belong to several providers, it asks first.

| What | What you need |
|---|---|
| Codex | `codex` installed and a ChatGPT account |
| Claude Code | `claude` installed and a Claude account |
| OpenRouter | a key from [openrouter.ai](https://openrouter.ai/settings/keys) |
| OpenCode Zen, OpenCode Go | a key from [opencode.ai](https://opencode.ai/console) |
| NVIDIA | a key from [build.nvidia.com](https://build.nvidia.com/settings/api-keys) |
| Claude API | a key from [platform.claude.com](https://platform.claude.com/settings/keys), or `ant auth login` |
| OpenAI API | a key from [platform.openai.com](https://platform.openai.com/api-keys) |
| Your own server | an address that speaks the OpenAI API, such as Ollama, LM Studio or Groq |

The variables `OPENROUTER_API_KEY`, `OPENCODE_API_KEY`, `NVIDIA_API_KEY`, `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` work too.

Switch models in the middle of a conversation with `/model`. The new model gets the conversation so far.

## Use it

| | |
|---|---|
| `/model`, `/connect` | switch models, connect accounts and keys |
| `/effort` | how long the model should think |
| `/mode` or Shift+Tab | what the agent needs your approval for |
| `/new`, `/resume`, `/compact` | new conversation, go back to an old one, summarise |
| `/status`, `/help`, `/exit` | usage and settings, help, quit |
| `/language` | language: English, Polski, Українська |
| `/theme`, `/logo` | dark or light background, play the animation again |
| `@file` | point at a file |
| Alt+V, on a Mac and Linux Ctrl+V | attach the picture from the clipboard |
| `/image`, `/image file.png` | the same, or attach a file |
| `!command` | run a command yourself; the model sees the result |
| Alt+Enter, on a Mac Ctrl+J | new line |
| Esc | stop the model |
| Ctrl+C twice | quit |

Modes:

- **Ask**: the agent reads on its own and asks before it changes anything. This is the default.
- **Edit**: changes project files without asking, asks about the rest.
- **Plan**: only reads and plans.
- **Never ask**: does everything by itself, outside the project too. You turn it on with `/mode`, with `--mode full`, or by choosing **4** when the agent asks for something. It lasts until you quit and is never remembered.

Commands that only look at the project, such as `git status`, `git log`, `ls` or `grep`, run without a question in every mode that runs commands. OpenCLI goes by a list of what it knows to be harmless. Anything else still asks: a command that writes, reaches outside the project or contains something OpenCLI can't check. Rules you set up in Claude Code to be asked stay in force.

### Pictures

Drag a picture into the window, press Alt+V (Ctrl+V on a Mac and Linux), or write `@photo.png`. Press Backspace right after its name to take it out again.

- PNG, JPEG, GIF and WebP work everywhere. Others, such as BMP, TIFF or HEIC, work when your system can open them.
- Large pictures are made smaller before they are sent, to at most 2000 pixels on the longer side.
- Not every model can see pictures. If yours can't, OpenCLI says so.
- On Linux the clipboard needs `wl-paste` or `xclip`, and resizing needs ImageMagick.
- From a script: `open -p -i photo.png "what is in this picture?"`. On a Mac, type `opencli` instead of `open`.

Without the interface, for example in a script:

```powershell
open -p "what does this project do?"
```

Nobody is there to approve changes in this mode, so they are refused. `--mode edit` or `--mode full` allows them. `open --help` lists the other options. On a Mac, type `opencli` instead of `open` here.

Put instructions for the agent in an `AGENTS.md` or `CLAUDE.md` file in your project's folder.

## Where your data is

Settings, history and conversations are in the `.opencli` folder in your home folder. API keys are in `keys.json` there, in **plain text**, as in many tools of this kind, so don't share that file. Set `OPENCLI_HOME` to use another folder.

Pictures you attach are copied to the `images` folder there, so that a conversation still has them when you come back to it. A copy is deleted 60 days after you last attached it.

Signing in to ChatGPT and Claude is handled by their official programs. OpenCLI never sees your passwords or tokens.

## Good to know

- OpenCode's free models aren't listed, because they only answer inside OpenCode itself.
- Codex and Claude Code use their own tools and their own approval rules. Models on an API key use OpenCLI's tools.
- Not every model is good with tools. When one doesn't support them, OpenCLI says so and you can still chat.
- Some Windows terminals don't report their background colour. If text is hard to read on a light background, type `/theme`.

## Development

```powershell
npm install
```

```powershell
npm test
```

GitHub runs the tests on macOS, Windows and Linux, and tries the installer on real Macs with Apple silicon and Intel. To release a version, change `version` in `package.json` and push a tag with the same number, such as `v0.2.0`. Once the tests pass, the Mac installer is added to the release. `npm run build:mac` builds it locally.

The interface texts are in `src/locales/`, one file per language. A test makes sure every language is complete.

To add a provider, add an entry to `src/providers/index.js` and an `about.<id>` text. The logo in the terminal is made from `assets/logo.png` by `scripts/make-logo.py`.
