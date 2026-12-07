# Agent

`POST /agent` runs a tool-calling loop: the LLM either calls tools or answers. Code lives in `src/agent/`.

| File | Role |
|---|---|
| `loop.py` | `AgentRun`, the loop |
| `registry.py` | `ToolRegistry`, `Tool` protocol, `ToolContext`, tool event types |
| `llm_client.py` | `LlmClient` interface; `ollama_client.py` and `openai_client.py` implement it |
| `event_stream.py` | SSE envelope |
| `run_store.py` | Paused runs waiting for `ask_user` answers (in memory) |
| `run_queue.py` | `RunQueue`, limits concurrently running runs (`AGENT_MAX_CONCURRENT_RUNS`) |
| `tools/` | One file per tool |

## How the loop works

1. **Start.** The run gets the system prompt `agent_prompt_<lang>.md` and the user prompt as its first two messages.
2. **Turn.** The LLM is called with the messages and all tool specs. Reasoning and content are streamed as they arrive.
3. **Answer or tools.**
   - No tool calls: the content is the final answer, the run ends with `run_finished`.
   - Tool calls: the assistant message is appended, then each tool runs in order. Its `ToolResult` text is appended as a `tool` message. Back to step 2.
4. **Limits.**
   - Each tool has `max_calls`. Calls above it are not executed; the LLM gets an error result instead.
   - After `AGENT_MAX_TURNS` turns, the last turn runs without tools and with `agent_max_turns_<lang>.md` appended, forcing an answer.
5. **Errors.**
   - Invalid arguments, unknown tools and exceptions inside a tool become error results the LLM sees. The run continues.
   - LLM errors end the run with `error` and `run_finished` (`finish_reason: "error"`).
6. **Asking the user.**
   - `ask_user` pauses the run. Its state goes to the run store and `awaiting_user` carries a `resume_token`; the stream ends.
   - `POST /agent/resume` with the token and the answer continues the run. The answer becomes the tool result.
   - `ask_user` is allowed once per run and always runs after the other tools of the same turn.
   - Turn and per-tool limits restart after a resume.
7. **Queue.** Only `AGENT_MAX_CONCURRENT_RUNS` runs (default 1) execute at once. Other `/agent` and `/agent/resume` requests wait in FIFO order and receive `run_queued` events with their position. A run frees its slot when its stream ends, including when it pauses for `ask_user`. A stream running longer than `AGENT_RUN_TIMEOUT` (300 s) ends with `error` and `run_finished`.

## Events

Every SSE frame is one JSON envelope:

```json
{
  "v": 1,
  "seq": 7,
  "run_id": "…",
  "step_id": "s3",
  "parent_step_id": null,
  "type": "tool_result",
  "payload": { "text": "…", "is_error": false }
}
```

- A **step** groups the events of one LLM turn or one tool call.
- `parent_step_id` is set for events of a nested LLM call inside a tool (e.g. `search_ai_act`).
- Payload models are in `src/models/agent_events.py`.

Typical order:

```
run_queued*             (only while waiting for a run slot)
run_started, system_prompt, user_message
turn_started, llm_request, queue_status, reasoning_delta*, content_delta*, tool_call*, llm_finished
tool_started, [tool_substep | rag_sources | guideline_sources | lookup_chunks | limit_reached]*, tool_result, tool_finished
… more turns …
run_finished            (or awaiting_user, or error + run_finished)
```

## Adding a tool

### 1. Implement it

Create `src/agent/tools/<name>.py`. A tool is any class matching the `Tool` protocol in `registry.py`:

```python
from typing import AsyncIterator

from agent.registry import AGENT_MAX_CALLS_PER_TOOL, ToolContext, ToolEvent
from models.agent_events import ToolResult, ToolSubstep
from pydantic import BaseModel, ConfigDict


class LookupTermArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    term: str


class LookupTermTool:
    name = "lookup_term"
    args_model = LookupTermArgs
    max_calls = AGENT_MAX_CALLS_PER_TOOL
    measures_energy = False

    async def invoke(
        self, args: LookupTermArgs, ctx: ToolContext
    ) -> AsyncIterator[ToolEvent]:
        yield ToolSubstep(label="lookup", detail=args.term)
        yield ToolResult(text=f"Definition of {args.term}: …")
```

- `args_model` defines the arguments. Its JSON schema is sent to the LLM. Arguments are validated before `invoke` runs.
- `invoke` is an async generator. It must yield a `ToolResult`; that text is what the LLM sees. Use `is_error=True` for failures the LLM should react to.
- Other events are optional and only go to the client:

  | Event | Use |
  |---|---|
  | `ToolSubstep` | Progress shown in the UI |
  | `RagSources`, `GuidelineSources`, `LookupChunks` | Sources shown in the UI |
  | `NestedEvent` | Events of an LLM call inside the tool; take the step id from `ctx.new_step()` (see `search_ai_act.py`) |

- `ctx` provides `run_id`, `dataset`, `language` and the original `user_prompt`. Log lines are prefixed with `[{ctx.run_id}]`.
- `measures_energy`:
  - `False`: the loop measures wall-clock energy around the call.
  - `True`: the tool reports its own energy on `RagSources`, `GuidelineSources` or nested `LlmFinished` events.
- Dependencies (index service, LLM client, loaded data) go into the constructor.

### 2. Describe it

Add an entry to `data/agent/agent_tools.json` for every configured language:

```json
"lookup_term": {
  "de": {
    "display_name": "Begriff nachschlagen",
    "description": "Wann und wofür das Modell dieses Werkzeug verwenden soll.",
    "parameters": { "term": "Der Begriff, z. B. „Anbieter“." }
  },
  "en": {
    "display_name": "Look up term",
    "description": "When and what the model should use this tool for.",
    "parameters": { "term": "The term, e.g. \"provider\"." }
  }
}
```

- `description` and the parameter texts are what the LLM sees, so this is where you steer when the tool gets used.
- `display_name` is for the UI.
- `parameters` keys must exactly match the fields of `args_model`.

### 3. Register it

In `src/main.py` (`lifespan`):

```python
tool_registry.register(LookupTermTool())
```

Registration fails at startup if texts are missing for a language or the parameter keys don't match.

### 4. Optionally

- Mention the tool in `data/agent/agent_prompt_<lang>.md` if its use depends on other tools.
- Mount any new data file in the compose files.
