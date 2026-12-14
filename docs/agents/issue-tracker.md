# GitHub Issues

Track requirements, specs and implementation tasks in `plutoless/bili-watch-party`. Before creating the first issue in a session, verify the target with `gh repo view --json nameWithOwner`.

- Save multiline issue text in a UTF-8 file and use `gh issue create --body-file <file>`.
- Read the issue and discussion with `gh issue view <number> --json number,title,body,labels,comments`. Use `gh issue list` to filter by state or label.
- Use GitHub sub-issues and dependencies. If unavailable, write `Part of #<number>` or `Blocked by: #<number>` in the child issue. A task is unblocked when all blockers have closed.
- Manage labels with `gh issue edit --add-label` or `--remove-label`. Use `gh issue comment --body-file <file>` to record the result or reason before closing.

When a skill requests a tracker item, create or read a GitHub issue and its discussion. Pull requests are outside the triage queue.
