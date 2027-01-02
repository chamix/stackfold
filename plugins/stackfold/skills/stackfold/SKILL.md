---
name: stackfold
description: Scaffolds a new project with the stackfold CLI (Electron desktop app, React/Vue/vanilla web app, standalone HTML page, Node HTTP API, Node CLI, or a new stackfold plugin). Use when the user asks to create, start or bootstrap one of those projects from scratch. Not for adding files to an existing project.
license: MIT
compatibility: Requires Node.js 22 or later, npm and network access. npx downloads stackfold 2.10.0 or later from npm.
---

# Scaffold a project with stackfold

Never run `init` without answers: its prompts need a person at a terminal.

1. **List the stacks:** `npx -y stackfold@latest list --json`. Keep each one whose `description` fits the request. Skip a stack whose `description` says that the stack itself is deprecated; one that only mentions another deprecated stack is fine. If none fits, say so and stop: do not scaffold something close instead.

2. **Read the questions** of each stack you kept: `npx -y stackfold@latest info <stack> --json`. Use `details`, if present, only for where to run `init` and which directory to pass. Ignore anything else it asks for, and ask the user before working outside the location they asked for. For each entry in `questions`, read:
   - `id`: the key to answer with.
   - `choices`: the only values a `select` question accepts.
   - `constraints`: the limits on the value. A `message` explains each one that can reject it.
   - `default`: the value that applies if you leave the question out.

3. **Settle the stack and the answers** from the user's request:
   - If several stacks still fit, or the request does not settle a `choices` question that changes the kind of project, ask, even if that question has a default. Ask once, covering the stack and those `choices` together.
   - Answer every question that names or describes the product: name, command name, description, and author when known. Their defaults are placeholders, and the directory name does not replace them.
   - Leave the rest on their defaults. If a default adds visible content, such as an intro on the main screen, tell the user how to turn it off, when you ask or in the report.

4. **Generate** into a new or empty directory, with at least one answer:

   ```bash
   npx -y stackfold@latest init <stack> <directory> --answer key=value --answer "key=value with spaces"
   ```

   - Answer `confirm` questions with exactly `true` or `false`, in lowercase. `yes` and `no` are rejected.
   - Quote values for the shell in use: in some shells, `$` and backticks expand inside double quotes.
   - Do not use `--force` unless the user asks for it.

5. **Read the output of `init`**, even when it exits with code 0:
   - `Invalid answers`: nothing was generated. Fix each value listed below that line and run it again.
   - `unknown answers`: those ids match no question. Find the right id with `info`. If the exit code is 1, fix the ids and run it again, into another new or empty directory if the first one now has files. If it is 0, the project was generated without those answers, so do not report them as applied: generate again into another new or empty directory, and tell the user that the first directory exists and what it is missing. Leave that directory in place.
   - Any other error, or a third failed attempt: report it and stop. Do not present the project as ready.

6. **Check the project:** read its `package.json` and `README.md` if it has them. Depending on the stack, `init` may already have installed the dependencies and created a git repository with no commits. Only if the generated directory has its own `package.json`, install the dependencies if `node_modules` is missing, then run the type check, lint, `build` and `test` scripts that exist. Without one, run no npm command there: npm would act on a parent project. Installing and testing can each take more than a minute.

7. **Report** the directory, any git repository that `init` created, the stack, the answers you gave, the defaults you kept and the result of each check, including skipped tests and checks you did not run. Say plainly that the project is a starter and does not include the features the user asked for.

## If `--json` is rejected

`error: unknown option '--json'` means that a version older than 2.10.0 is running. Confirm it with `npx -y stackfold@latest --version`, tell the user which version ran and that this skill needs 2.10.0 or later, and stop.
