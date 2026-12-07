# LLM Service

FastAPI service that answers questions about the AI Act. It offers two modes:

- **`/chat`**: single-shot RAG. Retrieves chunks from the vector index, prompts the LLM once and streams the answer.
- **`/agent`**: tool-calling agent. The LLM decides which tools to call (search, read source, check applicability, ask the user, ...) before answering. See [docs/agent.md](docs/agent.md).

On startup the service waits for the LLM endpoint and the embedding Ollama, pulls missing embedding models, and builds the vector indices for all datasets and guideline files.

## Layout

```
src/
  main.py      app setup, startup, tool registration
  api/         routes
  agent/       agent loop, LLM clients, tool registry, tools/
  models/      pydantic request and event models
  services/    RAG pipeline, index, embeddings, power metering, tracking
  utils/       logging, captcha, prompt helpers
```

## Endpoints

All responses are Server-Sent Events (`text/event-stream`). If `CAPTCHA_API_KEY` is set, `/chat` and `/agent` require a valid `frc_captcha_solution`.

### `POST /chat`

```json
{ "prompt": "string", "dataset": "ai_act_de", "frc_captcha_solution": "string" }
```

Each event is `{"type": ..., "content": ...}`:

| type | content |
|---|---|
| `heartbeat` | empty, sent first |
| `queue_position` | `{"position": n}` |
| `power_index` | energy used to build the index |
| `sources` | retrieved chunks (JSON string) |
| `power_prompt` | energy for retrieval and prompt building |
| `user` | the final prompt sent to the LLM |
| `assistant` | one generated token chunk |
| `power_response` | energy for generation |
| `error` | error message |

### `POST /agent`

```json
{ "prompt": "string", "language": "de", "frc_captcha_solution": "string" }
```

`language` selects the dataset whose id ends in `_<language>`. Streams agent events, see [docs/agent.md](docs/agent.md#events).

### `POST /agent/resume`

Continues a run paused by `ask_user`. Returns 404 if the token is unknown, expired or already used.

```json
{ "resume_token": "string", "answer": "string" }
```

## Configuration

### LLM and embeddings

| Variable | Default | Description |
|---|---|---|
| `LLM_PROVIDER` | `ollama` | `ollama` (native API) or `openai` (OpenAI-compatible endpoint) |
| `LLM_BASE_URL` | `http://$OLLAMA_HOST:11434` for ollama | Base URL, e.g. `http://litellm:4000/v1` |
| `OLLAMA_HOST` | | Ollama host, used if `LLM_BASE_URL` is unset |
| `LLM_API_KEY` | | API key for the `openai` provider |
| `LLM_MODELS` | | Comma-separated; the first one is used |
| `LLM_TIMEOUT` | `600` | Seconds per LLM request |
| `LLM_MAX_TOKENS` | `4096` | Max completion tokens |
| `TEMPERATURE` | `0.1` | |
| `CONTEXT_WINDOW` | `8000` | Context window in tokens |
| `OLLAMA_EMBEDDING_HOST` | | Ollama host for embeddings (required) |
| `EMBEDDING_MODELS` | | Comma-separated; the first one is used |

### Data and retrieval

| Variable | Default | Description |
|---|---|---|
| `DATASETS` | | JSON map of dataset id to chunks file, e.g. `{"ai_act_de":"combined.json"}`. The suffix after the last `_` is the language. |
| `SYSTEM_PROMPTS_FILE` | `system_prompts` | JSON map of dataset id to `/chat` system prompt |
| `TOP_N_CHUNKS` | `15` | Chunks retrieved per query |
| `PROMPT_BUFFER` | `1500` | Tokens kept free for prompt and answer; chunks fill `CONTEXT_WINDOW - PROMPT_BUFFER` |
| `ORDER_CHUNKS_FROM_SOURCE` | `false` | Order chunks by position in the source instead of score |
| `REINDEX_ON_STARTUP` | `true` | Rebuild indices on every start |

### Agent

| Variable | Default | Description |
|---|---|---|
| `AGENT_MAX_TURNS` | `12` | LLM turns per run before a forced final answer |
| `AGENT_MAX_CALLS_PER_TOOL` | `3` | Default call limit per tool |
| `AGENT_RESUME_TTL` | `900` | Seconds a paused run can be resumed |
| `AGENT_MAX_CONCURRENT_RUNS` | `1` | Runs executing at once; further `/agent` and `/agent/resume` requests are queued |
| `AGENT_RUN_TIMEOUT` | `300` | Seconds a run may execute per stream (queue time and the wait for an `ask_user` answer excluded) before it ends with an error |
| `AGENT_TOOLS_FILE` | `agent_tools.json` | Tool descriptions per language |
| `AGENT_SEARCH_AI_ACT_MAX_CALLS` | `2` | |
| `AGENT_SEARCH_AI_ACT_TOKEN_LIMIT` | | Token limit for retrieved chunks; unset uses `CONTEXT_WINDOW - PROMPT_BUFFER` |
| `AGENT_SEARCH_GUIDELINES_TOP_N` | `5` | |
| `AGENT_SEARCH_GUIDELINES_TOKEN_LIMIT` | `2500` | |
| `GUIDELINES` | built-in | JSON map of language to guideline files |
| `AGENT_READ_SOURCE_MAX_TOKENS` | `2500` | Above this, `read_source` returns an outline |
| `AGENT_APPLICABILITY_FILE` | `ai_act_geltung.json` | Applicability table |

### Other

| Variable | Description |
|---|---|
| `ALLOWED_ORIGINS` | Comma-separated CORS origins |
| `ROOT_PATH` | Path prefix behind a reverse proxy, e.g. `/llm-service` |
| `CAPTCHA_API_KEY`, `FRIENDLY_CAPTCHA_SITEKEY` | Friendly Captcha; verification is off without an API key |
| `CAPTCHA_OVERRIDE_SECRET` | Captcha solution that bypasses verification (for tests) |
| `MATOMO_ENDPOINT`, `MATOMO_TOKEN`, `MATOMO_SITE_ID` | Event tracking for `/chat` |

## Data files

All files are mounted into `/app/data/` (see the compose files):

- chunk files referenced by `DATASETS`, and the `SYSTEM_PROMPTS_FILE`
- `data/agent/`: `agent_tools.json`, `ai_act_geltung.json`, and per language `agent_prompt_<lang>.md`, `agent_max_turns_<lang>.md`, `search_ai_act_prompt_<lang>.md`
- `data/guidelines/*.json`: guideline and code of practice chunks
- `data/ai_act_structure/ai_act_structured_<lang>.json`: structured AI Act for `read_source`

Indices are stored in `/app/data/indices/`, logs in `/app/logs/`.

## Running

```sh
docker compose up -d --build llm-service
```

The container listens on port `8000`; `docker-compose.yml` maps it to `127.0.0.1:8085`. For local runs against an external LLM gateway see the header of `docker-compose.local.yml`.
