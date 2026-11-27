---
description: Sign the antigravity-search plugin in to Google (stores its own credentials)
---

Run the antigravity-search login script with the Bash tool:

````bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/login.mjs"
```

Pass `timeout: 300000` to the Bash call: the OAuth callback can wait up to five
minutes for the user to finish signing in, and the Bash default of 120 s would
kill the login script first.

It opens a browser for Google sign-in and captures the local OAuth callback on
port 51121. If the machine is headless (the user's browser cannot reach
localhost:51121), run it with `--paste` instead and have the user paste the
callback URL. Tell the user what is happening and report the signed-in email and
project id from the script's output. Never quote or store the tokens it prints.
````
