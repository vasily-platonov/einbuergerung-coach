---
name: factory-fix
description: Software Factory feedback run. Addresses review comments or a maintainer's instruction on a pull request the factory opened - the builder fixes, the gates re-run, new commits go to the same branch. Use when the user says "/factory-fix 57 <what to change>" or asks the factory to rework its pull request.
argument-hint: "<pr-number> [what to change]"
---

# Software Factory: fix a pull request

Arguments: `$ARGUMENTS` — the first word is the pull request number, everything after it is the maintainer's instruction (may be empty; review comments left on the pull request by repository members are picked up either way).

1. Run `node .claude/skills/factory/scripts/factory.mjs feedback <pr> --note "<instruction>"` (omit `--note` when there is no instruction). Pass the instruction verbatim.
2. The command prints a JSON action with the issue number in `issue`. From here follow **The loop** (step 2 onwards), **When an agent goes wrong** and **Rules** in `.claude/skills/factory/SKILL.md` exactly: run the requested subagent with `Read your brief at <briefFile> and carry it out.`, write its JSON to `resultFile`, run `node .claude/skills/factory/scripts/factory.mjs next <issue>`, and repeat until `done`.
3. Report the final `message` to the user.

The script refuses pull requests the factory did not open, and cancels the push if someone changed the branch while the agents worked.
