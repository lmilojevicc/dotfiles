# CLIProxyAPI models

Registers the local [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) server as the `cliproxyapi` provider and discovers its model list on every Pi model refresh, so no model is declared by hand.

## Why this exists

`models.json` cannot do this: it only accepts a static `models` array, and Pi's only discovery hook is `refreshModels` on a registered provider. CLIProxyAPI's default `GET /v1/models` is deliberately limited to the OpenAI shape (`id`, `object`, `created`, `owned_by`); the maintainer documents `GET /v1/models?client_version=1` as the extended catalog ([CLIProxyAPI#7266](https://github.com/router-for-me/CLIProxyAPI/issues/7266), closed as not planned for the default endpoint).

This extension reads both:

| Source                            | Fields used                                                                                                                    |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `GET /v1/models`                  | authoritative set of available model IDs                                                                                       |
| `GET /v1/models?client_version=1` | `slug`, `display_name`, `description`, `context_window`, `max_tokens`, `input_modalities`, `supported_reasoning_levels.effort` |

A model is registered only when both sources describe it. An advertised ID without catalog metadata is **not** registered with guessed limits: it is listed by `/cliproxyapi-models` and on stderr, so nothing silently runs with a wrong context window.

## Configuration

- Base URL: `CLIPROXYAPI_BASE_URL`, else `http://127.0.0.1:8317/v1`.
- API key: the resolved provider credential, else `CLI_PROXY_API_KEY` (the same variable `models.json` uses).

Both are read at startup for the base URL and per request for the key. If `~/.pi/agent/models.json` still declares a `cliproxyapi` provider, its `models` list is unnecessary; delete the block once this extension is installed, or keep it and leave `models` out.

## Behavior

- Chat models only. Image and video models advertised by `/v1/models` are skipped as missing, because Pi image providers need per-API implementations.
- `contextWindow` is `context_window`; `maxTokens` is `max_tokens`.
- `reasoning` is true only when the catalog advertises reasoning efforts, and `thinkingLevelMap` publishes exactly those levels (`off` is hidden unless the proxy advertises it).
- `input` is the intersection of `input_modalities` with `text` and `image`.
- Names use the catalog's variant description (`Gemini 4 Hydrogen (XHigh)`) so thinking-level siblings stay distinguishable.
- Cost is zero: CLIProxyAPI reports no pricing, and subscription-backed routes have none.
- API type is `openai-completions` with `Authorization: Bearer`.
- The extension factory fetches once at startup (1.5 s timeout) so the list is ready for startup model selection and `pi --list-models`; a later failure keeps the last in-memory list. There is no disk snapshot, and offline/cache-only refreshes reuse the in-memory list.
- Skipped IDs are reported by `/cliproxyapi-models`; the stderr report only appears on headless hosts, where a TUI does not own the terminal.

## Command

`/cliproxyapi-models` reports how many models are registered and which advertised IDs were skipped for lack of catalog metadata.

## Test

```bash
npm test
```
