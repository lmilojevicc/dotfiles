---
description: Sign the antigravity-search plugin in to Google (store shared with the Claude Code plugin)
---

Help the user manage the antigravity-search plugin's Google sign-in.

Current login state:

!`node ~/dotfiles/claude/antigravity-search/scripts/login.mjs --status`

If the state above already shows a signed-in account with a fresh token, tell
the user they are already signed in and stop there — unless the user appended
"force" to this command or explicitly asked to re-authenticate, in which case
continue below.

To (re-)authenticate, run this Bash command with a generous timeout (pass
`timeout` of 300000 ms or more): the OAuth callback can wait up to five minutes
while the user completes sign-in in the browser.

```bash
node ~/dotfiles/claude/antigravity-search/scripts/login.mjs
```

The script opens the browser and captures the local OAuth callback on port 51121. On a headless machine whose browser cannot reach localhost:51121, run it
with `--paste` and ask the user to paste the full callback URL instead.

Report the signed-in email and project id from the script output. Never quote,
store, or echo any tokens it prints.
