# opencode-cliproxy

Autodiscovered [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) models for
OpenCode — the OpenCode counterpart of the pi `cliproxyapi-models` extension.

## Why this exists

OpenCode V2 only autodiscovers Ollama, LM Studio and vLLM locally; every other
OpenAI-compatible endpoint is documented as "list models explicitly". A hand-maintained
models map rots whenever CLIProxyAPI channels change, and guessing limits from an
external catalog can silently mismatch what the proxy route actually serves.

This plugin registers the `cliproxyapi` provider and discovers its models, declaring
nothing by hand. It reads both:

| Source                            | Fields used                                                                                                                                  |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/models`                  | authoritative set of available model IDs                                                                                                     |
| `GET /v1/models?client_version=1` | `slug`, `display_name`, `description`, `context_window`/`max_context_window`, `max_tokens`, `input_modalities`, `supported_reasoning_levels` |

A model is registered only when both sources describe it. An advertised ID without
catalog metadata is **not** registered with guessed limits: it is logged to the server
log (once per distinct set) as missing, so nothing silently runs with a wrong context
window. Costs are zero — the proxy reports no pricing, and subscription-backed routes
have none.

## Behavior

- Chat models only: embedding/TTS/image/video-shaped IDs are filtered out.
- `limit.context` is `context_window` (falling back to `max_context_window`);
  `limit.output` is `max_tokens`.
- Every advertised reasoning effort becomes a model variant (`cliproxyapi/<model>#high`
  and friends) that sends `reasoning_effort` in the request body.
- `capabilities.input` is the intersection of `input_modalities` with `text` and
  `image` (text-only when absent).
- Names use the catalog's variant description (`GPT-6.1 Sol (High)`) so thinking-level
  siblings stay distinguishable.
- The plugin fetches once at startup, then re-discovers every `refreshMs`;
  `ctx.provider.reload()` publishes new models in `/models` without a restart. A failed
  poll keeps the last inventory.

## Configuration

- Base URL: `baseURL` option, else `http://127.0.0.1:8317/v1`.
- API key: first set variable of `apiKeyEnv` (default `$CLI_PROXY_API_KEY` — the same
  variable pi's extension and `models.json` use — then `$CLIPROXY_API_KEY`).

The key is read from the OpenCode server's environment, never from tracked config.

```jsonc
// opencode.jsonc (already registered in this repo)
{
	"plugins": [{ "package": "./plugins/opencode-cliproxy", "options": {} }],
}
```

| Option        | Default                                     | Meaning                                       |
| ------------- | ------------------------------------------- | --------------------------------------------- |
| `enabled`     | `true`                                      | Set `false` to skip the plugin                |
| `baseURL`     | `http://127.0.0.1:8317/v1`                  | CLIProxyAPI OpenAI-compatible endpoint        |
| `apiKeyEnv`   | `["CLI_PROXY_API_KEY", "CLIPROXY_API_KEY"]` | Env vars; first set one provides the api key  |
| `providerID`  | `cliproxyapi`                               | OpenCode provider id                          |
| `displayName` | `CLIProxyAPI`                               | Name shown in `/models`                       |
| `refreshMs`   | `300000`                                    | Discovery poll interval; `0` disables polling |
| `timeoutMs`   | `5000`                                      | Per-request timeout                           |

## Tests

```sh
bun test tests/
```
