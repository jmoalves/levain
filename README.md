# Levain [![Github Created At](https://img.shields.io/github/created-at/jmoalves/levain)](https://github.com/jmoalves/levain) [![Release](https://img.shields.io/github/v/release/jmoalves/levain) ![GitHub Release Date](https://img.shields.io/github/release-date/jmoalves/levain?display_date=published_at&label=%20)](https://github.com/jmoalves/levain/releases/latest)

[![Check sources](https://github.com/jmoalves/levain/actions/workflows/checkSources.yml/badge.svg)](https://github.com/jmoalves/levain/actions/workflows/checkSources.yml)
[![Unit tests](https://github.com/jmoalves/levain/actions/workflows/test-unit.yml/badge.svg)](https://github.com/jmoalves/levain/actions/workflows/test-unit.yml)
[![codecov](https://codecov.io/gh/jmoalves/levain/graph/badge.svg?token=24E0G0XZNF)](https://codecov.io/gh/jmoalves/levain)
[![Test - e2e](https://github.com/jmoalves/levain/actions/workflows/test-e2e.yml/badge.svg)](https://github.com/jmoalves/levain/actions/workflows/test-e2e.yml)

_Something to help you make your software grow._

Levain is a declarative development environment installer and shell manager powered by YAML recipes (`*.levain.yaml`). Define the tools, versions, and environment variables your projects need once, then install, update, activate, or export a manual setup guide for any machine.

---

## Installing Levain (Windows PowerShell)

Install the latest release to `$HOME\levain` using `install.ps1`:

```powershell
iwr https://github.com/jmoalves/levain/releases/latest/download/install.ps1 -UseBasicParsing | iex
```

You can combine optional PowerShell variables before piping to `iex`:

| Variable | Purpose | Example |
| :--- | :--- | :--- |
| `$levainHome` | Custom installation directory (preserved automatically on upgrade if unset) | `$levainHome="C:\dev-env"` |
| `$levainRepo` | Custom recipes repository to add (defaults to [`jmoalves/levain-pkgs`](https://github.com/jmoalves/levain-pkgs) on fresh installs; existing repos are preserved on upgrade if unset) | `$levainRepo="https://git.example.org/team/levain-pkgs.git"` |
| `$levainUrlBase` | Mirror / proxy base URL for Levain releases (also point the outer `iwr` URL to `$levainUrlBase`) | `$levainUrlBase="https://mirror.example.org/github-proxy/jmoalves/levain"` |
| `$levainVersion` | Pin a specific Levain release (use `/releases/download/v$levainVersion/install.ps1` for pre-releases or specific tags) | `$levainVersion="1.1.6"` |
| `$levainBundle` | `"true"` installs official signed `deno.exe` + `levain.bundle.js` instead of `levain.exe` (useful if endpoint security blocks compiled binaries); preserved automatically on upgrade unless set to `"false"` | `$levainBundle="true"` |
| `$levainProxy` | HTTP proxy for downloading Levain archives (also pass `-Proxy $levainProxy -ProxyUseDefaultCredentials` to the outer `iwr`; uses default Windows credentials unless `$levainProxyUseDefaultCredentials="false"`) | `$levainProxy="http://proxy.example.org:8080"` |
| `$levainHeadless` | Non-interactive install (for CI or automation) | `$levainHeadless="true"` |

Example combining a custom home directory and recipe catalog for a fresh install:

```powershell
$levainHome="C:\dev-env"; $levainRepo="https://git.example.org/team/levain-pkgs.git"; iwr https://github.com/jmoalves/levain/releases/latest/download/install.ps1 -UseBasicParsing | iex
```

Example pinning a specific release (including pre-releases) or downloading through a corporate proxy:

```powershell
$levainVersion="1.1.6"; iwr "https://github.com/jmoalves/levain/releases/download/v$levainVersion/install.ps1" -UseBasicParsing | iex
$levainProxy="http://proxy.example.org:8080"; iwr https://github.com/jmoalves/levain/releases/latest/download/install.ps1 -UseBasicParsing -Proxy $levainProxy -ProxyUseDefaultCredentials | iex
```

To **upgrade an existing Levain installation** (including `v0.93.1` → `v1.1.x`) without reinstalling packages or re-specifying `$levainHome` / `$levainRepo`, run `install.ps1` directly (for pre-releases, use the `/releases/download/v$levainVersion/install.ps1` URL above) — it backs up the previous engine and preserves your existing `levain.config.json`, repositories, installed packages, and `bundle` mode (add `$levainBundle="true"` if migrating from `levain.exe` to `bundle`).

> **Windows PowerShell `ExecutionPolicy` note:** Installing Levain places `levain.ps1` alongside `levain.cmd` and registers a hook in your PowerShell `$PROFILE` so `levain activate` can update the current PowerShell session. On fresh Windows 10/11 client installations where the default execution policy is `Restricted` (which blocks `.ps1` scripts, including bare `levain` in PowerShell), enable local user scripts once with:
> ```powershell
> Set-ExecutionPolicy RemoteSigned -Scope CurrentUser
> ```
> *(If corporate policy enforces `AllSigned`, invoke `levain.cmd ...` explicitly in PowerShell, or use `cmd.exe` / Git Bash.)*

---

## Quick Start — Documentation Lives Inside Levain

Levain is designed to be **self-documenting** from the terminal (in English and Brazilian Portuguese), so you rarely need an external manual:

```bash
levain --help                        # Overview of commands, flags, and examples
levain <command> --help              # Detailed options and examples for any command
levain list jdk                      # Search available packages
levain install jdk maven             # Install packages and their dependencies
levain activate                      # Load the current project's .levain.yaml in your terminal
levain explain maven > guide.md      # Generate a manual step-by-step Markdown setup guide
levain actions copy                  # Inspect recipe actions and their usage syntax
```

### Core Commands

| Command | What it does |
| :--- | :--- |
| `levain list [search...]` | List available recipes (optionally filtered). |
| `levain install [packages...]` | Install packages and dependencies (defaults to `./.levain.yaml`). |
| `levain update [packages...]` | Refresh repositories and update installed or specified packages. |
| `levain activate [packages...]` | Activate a Levain environment directly in your current shell (`cmd`, PowerShell, Git Bash, Cmder). |
| `levain shell [packages...]` | Open a new configured interactive shell (defaults to `./.levain.yaml`). |
| `levain explain [--raw \| --uninstall] [packages...]` | Emit a clean Markdown manual setup or uninstall playbook so you are never locked into Levain. |
| `levain info [--verbose] [--json] [packages...]` | Inspect Levain status, repository paths, dependency order, or machine-readable JSON metadata. |
| `levain actions [search...]` | Browse all recipe actions with descriptions and usage syntax. |
| `levain clone [--dirs] <url>` | Clone a Git repository and open its configured Levain shell. |
| `levain clean [--all] [--deep]` | Clean old backups, temporary files, logs, or download cache. |

### Integrated terminals on Windows

Windows Terminal and the VS Code integrated terminal host ordinary shells; Levain must be initialized in the shell
that runs inside them. Install Levain, then open a fresh terminal in your project's directory (containing
`.levain.yaml`) and run `levain activate`. Alternatively, specify packages, for example
`levain activate git jdk-21`. Activation prepares the packages and changes the **current terminal's** environment;
it does not change the editor, other terminals, or their parent processes.

The examples below use Windows PowerShell (`powershell.exe`). Levain's installer normally initializes it
automatically. If `levain activate` reports missing shell integration, run the following in the same kind of
PowerShell terminal you intend to use, then close and reopen that terminal:

```powershell
levain _activate-machine init --powershell --powershell-profile "$PROFILE"
```

This writes the Levain function to that host's current-user profile. Profiles may differ between Windows PowerShell,
PowerShell 7, and terminal hosts; repeat the initialization in each host as needed. Ensure profiles are enabled
(do not use `-NoProfile`) and permitted by your PowerShell execution policy. The function dot-sources the Levain
wrapper so activation can update the current shell; invoking `levain.exe activate` directly cannot do that.

To **automatically activate on startup**, use one of these optional profiles. Activation can install packages or
prompt for updates, so use it only for projects and recipes you trust.

**PowerShell — Windows Terminal:** Open Settings → Open JSON file and add an entry to `profiles.list`. Replace the
project path with the directory containing `.levain.yaml` (keep the doubled backslashes in JSON), then open the
new profile:

```json
{
  "name": "Levain project",
  "commandline": "powershell.exe -NoExit -Command \"levain activate\"",
  "startingDirectory": "C:\\path\\to\\project"
}
```

**PowerShell — VS Code:** In the project's workspace settings (`.vscode/settings.json`), add the following, then select
**Terminal: Select Default Profile** → **Levain project** and open a new terminal:

```json
{
  "terminal.integrated.cwd": "${workspaceFolder}",
  "terminal.integrated.profiles.windows": {
    "Levain project": {
      "path": "powershell.exe",
      "args": ["-NoExit", "-Command", "levain activate"]
    }
  }
}
```

**Command Prompt (`cmd.exe`):** Initialize the CMD hook once from an initialized Levain shell, then open a fresh
Command Prompt:

```cmd
levain _activate-machine init --cmd
```

In the new shell, run `levain activate` to activate manually. For startup activation, add a profile to Windows
Terminal's `profiles.list` (set `startingDirectory` to the project folder):

```json
{
  "name": "Levain project (Command Prompt)",
  "commandline": "cmd.exe /K \"levain activate\"",
  "startingDirectory": "C:\\path\\to\\project"
}
```

In VS Code, add this profile to `.vscode/settings.json`, select it under **Terminal: Select Default Profile**, and
open a new terminal:

```json
{
  "terminal.integrated.profiles.windows": {
    "Levain project (Command Prompt)": {
      "path": "cmd.exe",
      "args": ["/K", "levain activate"]
    }
  }
}
```

**Git Bash:** Initialize its profile once, then open a fresh Git Bash terminal:

```bash
levain _activate-machine init --bash
```

Run `levain activate` there to activate manually. For automatic startup, the following Windows Terminal profile
starts Git Bash, activates the project, and keeps the configured shell open. Adjust the Git for Windows path if
needed, and set `startingDirectory` to the project folder:

```json
{
  "name": "Levain project (Git Bash)",
  "commandline": "\"C:\\Program Files\\Git\\bin\\bash.exe\" --login -i -c \"levain activate; exec bash -i\"",
  "startingDirectory": "C:\\path\\to\\project"
}
```

In VS Code, add the profile to `.vscode/settings.json`, adjust the Git for Windows path if needed, select it under
**Terminal: Select Default Profile**, and open a new terminal:

```json
{
  "terminal.integrated.profiles.windows": {
    "Levain project (Git Bash)": {
      "path": "C:\\Program Files\\Git\\bin\\bash.exe",
      "args": ["--login", "-i", "-c", "levain activate; exec bash -i"]
    }
  }
}
```

Open the folder containing `.levain.yaml` as the workspace (in a multi-root workspace, select the appropriate
folder for the terminal). Verify activation with `$env:LEVAIN_CURRENT` in PowerShell, `echo %LEVAIN_CURRENT%` in
Command Prompt, or `echo "$LEVAIN_CURRENT"` in Git Bash; run a project tool such as `java -version` if its JDK
recipe is included. Each new terminal needs its own activation.

---

## Platform Support & Branches

- **Platforms:** Windows (`x86_64`) is the primary target and ships as a single compiled `levain.exe` wrapped by `levain.cmd`, `levain.ps1`, and `levain.sh`. macOS and Linux support is part of the core architecture (`levain.sh` + OS-scoped recipe blocks `cmd.<stage>.{posix,windows,linux,darwin}`).
- **`master`:** Active **Levain v1 (Deno 2)** codebase.
- **`v0.x`:** Maintenance branch for legacy **Levain v0 (Deno 1.46.3)** hotfixes.

---

## Contributing, Maintaining & Security

- **Contributing & local setup:** [`CONTRIBUTING.md`](CONTRIBUTING.md)
- **Architecture & release runbook (maintainers):** [`docs/MAINTAINING.md`](docs/MAINTAINING.md)
- **CLI Performance Benchmarks (historical trend):** [Levain Benchmarks Dashboard](https://jmoalves.github.io/levain/benchmarks/)
- **Windows testing matrix (CI, SSH, Sandbox, local):** [`testing/WINDOWS.md`](testing/WINDOWS.md)
- **AI assistant & repository engineering guidelines:** [`AGENTS.md`](AGENTS.md)
- **Stabilization roadmap:** [`ROADMAP.md`](ROADMAP.md)
- **Security policy:** [`SECURITY.md`](SECURITY.md)
