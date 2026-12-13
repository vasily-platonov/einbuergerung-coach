---
name: factory-init
description: Sets up the local Software Factory in this repository - checks prerequisites, makes sure the grill-with-docs skill is installed, detects the project's build, lint and test commands, writes them to the factory config, and creates the GitHub labels. Use once after copying the factory into a repository, or when the user asks to configure or check the factory.
disable-model-invocation: true
---

# Software Factory: setup

Do these in order and report the outcome of each.

## 1. Check

Run `node .claude/skills/factory/scripts/factory.mjs doctor`. It reports on Node.js, the config, the `origin` remote, GitHub CLI authentication, the installed agents and the `grill-with-docs` skill. If a check other than the skill fails, tell the user what to fix (for example `gh auth login`) and stop; do not try to authenticate for them. A missing skill is handled in step 2.

## 2. Required skills

Complex issues are grilled before planning with the `grill-with-docs` skill, which needs the `grilling` and `domain-modeling` skills too. Always check them, even when the factory was set up before: run `node .claude/skills/factory/scripts/factory.mjs skills`.

- `ok: true`: report where each skill was found and go on.
- `ok: false`: run `node .claude/skills/factory/scripts/factory.mjs skills --install`, which installs the Claude Code plugin that ships them (`claude plugin install mattpocock-skills@claude-plugins-official`). If it is still not `ok`, show the user the `instruction` from the output and stop: the factory cannot handle complex issues without these skills. The only alternative is to turn grilling off with `"grill": { "enabled": false }` in `.claude/skills/factory/config.json`; do that only if the user asks for it.

If the repository also uses the CI edition (`.factory/` exists), tell the user to run `node .factory/bin/factory.mjs skills` as well: CI reads the skills from `.claude/skills/` in the checkout, so they must be committed there.

## 3. Detect the project's commands

Inspect the repository — manifests, lockfiles, CI workflows, Makefiles, task runners, documentation — and work out the commands a contributor uses. Prefer what CI already runs, because those are known to work. Record only commands you found evidence for; leave `null` where the project has nothing, and do not invent a command that might work.

Fill these keys in `.claude/skills/factory/config.json`:

- `commands.setup`: what must run in a fresh checkout before anything else (dependency install, code generation, browser install for UI tests), non-interactive, in order. The agents work in a separate git worktree, so this matters: without it there are no installed dependencies there.
- `commands.build`, `commands.lint`, `commands.typecheck`: one command each, or `null`.
- `commands.test.unit`, `commands.test.integration`, `commands.test.ui`: non-interactive (no watch mode), exiting non-zero on failure. When one command runs everything and a category cannot be selected, give it for `unit` and leave the others `null`.
- `tests.<category>.patterns`: add this only when the project's test files do not follow common naming (`*.test.*`, `tests/integration/**`, `e2e/**` and similar are recognised by default). Patterns are globs relative to the repository root, specific enough that a file matches only its own category.

The config is committed, so every command must work unchanged on each contributor's machine and OS:

- Never write a machine-specific path or variable into a command (`set "JAVA_HOME=C:\..." && ...`, `export ANDROID_HOME=...`). If the build needs one, put it in `.factory-local/env.json` in the main checkout (a JSON object of string values; every key becomes an environment variable of the commands, the file is not committed) and tell the user to create the file on each machine. `doctor` shows which keys it sets.
- Commands run through `cmd.exe` on Windows and `sh` elsewhere. A wrapper in the repository root (`gradlew`, `mvnw`) is not found by name on Windows when `NoDefaultCurrentDirectoryInExePath` is set. If the team uses one OS, write the explicit form (`.\gradlew.bat` or `./gradlew`); if it uses several, propose a small `node` script in the repository that picks the right wrapper, and use `node <script> <args>` as the command.

Show the user the proposed values and what you based them on before writing. If the config already has commands, keep the user's values unless they are clearly stale, and say what you would change.

Then tell the user about gaps: no integration tests, a UI without UI test tooling, tests that need services or secrets not available locally.

## 4. Labels

Ask the user whether to create the factory labels in the GitHub repository (it adds about a dozen labels). On yes, run `node .claude/skills/factory/scripts/factory.mjs labels`.

## 5. Agent rule: issue first, then the factory

In a repository with the factory, no agent should start changing code on its own: every change starts with a GitHub issue and is then made by the factory. Put this rule where agents read their instructions.

- Find the instruction file: `AGENTS.md` at the repository root if it exists, otherwise `CLAUDE.md`; if neither exists, create `AGENTS.md`. If the file already contains `<!-- software-factory:issue-first -->`, replace the text between that marker and `<!-- /software-factory:issue-first -->` with the block below (keeping it current) and change nothing else.
- Otherwise add the block below near the top of the file, after any short header note, and show the user the result.
- If the repository has other agent instruction files (`GEMINI.md`, `.github/copilot-instructions.md`, `.cursor/rules/` and the like), add a one-line pointer to this rule in each of them.

```markdown
<!-- software-factory:issue-first -->
## Change workflow: issue first, then the factory

This repository uses the Software Factory (`.claude/skills/factory`). This rule applies to every agent, whoever asks and however the request is phrased: do not start changing the code yourself.

1. **Issue first.** Any request to change, fix or add code (sources, tests, build configuration, app content) starts with a GitHub issue. Draft the title and body — goal, context, acceptance criteria — show the draft to the user, and create it with `gh issue create` once they confirm.
2. **Then the factory.** The change itself is made only by running the factory on that issue: `/factory <number>` (or the `factory` label and `/factory next`). Changes to a factory pull request go through `/factory-fix <pr> <note>`.
3. **Until then, read-only.** Without an issue you may answer questions, explore and explain the code, review, diagnose and propose a plan, but you do not edit those files, commit, push or open pull requests.

The factory's own stages (the `factory-*` subagents and the `factory` / `factory-fix` skills) are exempt: changing code on the issue's branch is their job.
<!-- /software-factory:issue-first -->
```

## 6. Finish

Run `doctor` again and show the result. Remind the user to commit `.claude/` and the instruction file from step 5 so the configuration and the rule are shared, and that an issue is handed to the factory by the `factory` label and `/factory`, or directly with `/factory <number>`.
