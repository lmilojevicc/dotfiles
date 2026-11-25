# opencode-cliproxy

Autodiscovered [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) models for
OpenCode, with context/output limits, tool support and costs autoconfigured from the
[models.dev](https://models.dev) catalog.

OpenCode V2 has built-in local discovery for Ollama, LM Studio and vLLM only; this
plugin gives CLIProxyAPI's OpenAI-compatible endpoint the same treatment via the
`ctx.provider.transform` / `ctx.provider.reload()` plugin API.

## Behavior

- Reads `GET <baseURL>/models` at startup and every `refreshMs`; new channels show up
  in `/models` without a restart, removed ones drop off. A failed poll keeps the last
  inventory.
- Filters non-chat channels (embeddings, TTS, image/video, rerank, moderation).
- Enriches each id from models.dev: display name, `limit.context`/`limit.output`,
  `capabilities.tools` and cost tiers. Effort suffixes (`-high`, `-thinking`, …) are
  stripped before matching. Unknown ids keep conservative fallbacks, so discovery never
  blocks on a catalog miss. The catalog is fetched once per `catalogTtlMs`.
- Registers one provider (id `cliproxyapi` by default) on the
  `@opencode/ai/providers/openai-compatible` runtime; model references are
  `cliproxyapi/<modelID>`.

## Setup

```sh
bun install   # in this directory
```

Then in `opencode/opencode.jsonc`:

```jsonc
{
	"plugins": [{ "package": "./plugins/opencode-cliproxy", "options": {} }],
}
```

Auth: export the CLIProxyAPI client api key as `CLIPROXY_API_KEY` in the OpenCode
server's environment. Never put the key in `opencode.jsonc` — that file is tracked.

Model references: `cliproxyapi/gpt-6.1-sol-high` → model id `gpt-6.1-sol-high` is sent
to the proxy verbatim, so CLIProxyAPI routing aliases keep working.

## Options

| Option            | Default                    | Meaning                                         |
| ----------------- | -------------------------- | ----------------------------------------------- |
| `enabled`         | `true`                     | Set `false` to skip the plugin                  |
| `baseURL`         | `http://127.0.0.1:8317/v1` | CLIProxyAPI OpenAI-compatible endpoint          |
| `apiKeyEnv`       | `CLIPROXY_API_KEY`         | Env var holding the client api key              |
| `providerID`      | `cliproxyapi`              | OpenCode provider id                            |
| `displayName`     | `CLIProxyAPI`              | Name shown in `/models`                         |
| `refreshMs`       | `300000`                   | Discovery poll interval; `0` disables polling   |
| `catalogTtlMs`    | `21600000`                 | models.dev re-fetch interval                    |
| `fallbackContext` | `200000`                   | Context tokens for ids the catalog doesn't know |
| `fallbackOutput`  | `32000`                    | Output tokens for ids the catalog doesn't know  |

## Tests

```sh
bun test tests/
```
