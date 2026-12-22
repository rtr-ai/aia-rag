"""Offline phase tests: no model loading, HTTP requests or hardware required."""
import asyncio
import json
from pathlib import Path
import runpy
import sys
from types import ModuleType, SimpleNamespace
import unittest
from unittest.mock import Mock, patch, mock_open

SRC = Path(__file__).resolve().parents[1] / "src"


def module(name, **attrs):
    result = ModuleType(name)
    result.__dict__.update(attrs)
    return result


def stubs():
    paths = SimpleNamespace(get_project_root=lambda: str(SRC.parent))
    logger = Mock()
    class HTTPException(Exception):
        pass
    return {
        "fastapi": module("fastapi", HTTPException=HTTPException),
        "ollama": module("ollama", AsyncClient=Mock()),
        "pynvml": module("pynvml"),
        "psutil": module("psutil"),
        "services": module("services", __path__=[]),
        "services.embedding_service": module("services.embedding_service", EmbeddingService=Mock()),
        "services.index_service": module("services.index_service", IndexService=Mock()),
        "services.reranker_service": module("services.reranker_service", RerankerService=Mock()),
        "services.tokenizer_service": module("services.tokenizer_service", TokenizerService=Mock()),
        "services.matomo_tracking_service": module("services.matomo_tracking_service", matomo_service=Mock()),
        "services.dataset_configuration": module("services.dataset_configuration", DatasetConfiguration=object),
        "utils": module("utils", __path__=[], path_utils=paths),
        "utils.logger": module("utils.logger", get_logger=Mock(return_value=logger)),
        "utils.prompt_utils": module("utils.prompt_utils", generate_prompt=Mock(return_value="Prompt")),
        "models": module("models", __path__=[]),
        "models.chat_request": module("models.chat_request", ChatRequest=object),
        "models.manual_index": module("models.manual_index", ChunkNode=object, ManualIndex=object),
        "models.sources": module("models.sources", Source=SimpleNamespace, RelevantChunk=SimpleNamespace, SourceList=object),
    }


class Counters:
    RAM_POWER_FACTOR = 0.375
    def __init__(self):
        self.clock = 0.0
        self.cpu = 0.0
        self.gpu = 0.0
        self.ram = 8.0
    def phase_snapshot(self):
        return self.clock, self.cpu, self.gpu, self.ram
    def advance(self, seconds):
        self.clock += seconds
        if self.cpu is not None:
            self.cpu += seconds * 10
        if self.gpu is not None:
            self.gpu += seconds * 20
    def get_initial_power_consumption(self):
        return {"duration": 100, "total_kWh": 1}


class PhaseTests(unittest.TestCase):
    def setUp(self):
        self.dependencies = stubs()
        self.context = patch.dict(sys.modules, self.dependencies)
        self.context.start()
        self.addCleanup(self.context.stop)
        self.power = runpy.run_path(str(SRC / "services/power_meter_service.py"))
        self.Phase = self.power["PhasePowerMeter"]

    def test_intervals_are_exclusive_and_sum_to_hardware_delta(self):
        meter = Counters()
        phase = self.Phase(meter)
        phase.switch("retrieval")
        meter.advance(2)
        phase.switch("rerank")
        meter.advance(3)
        phase.switch("retrieval")
        meter.advance(4)
        phase.stop()
        # Network/tracking gaps outside stages must not be counted.
        meter.advance(100)
        phase.switch("generation")
        meter.advance(5)
        phase.stop()
        rows = [phase.payload(name) for name in ("retrieval", "rerank", "generation")]
        self.assertEqual([row["duration"] for row in rows], [6, 3, 5])
        self.assertAlmostEqual(sum(row["cpu_kWh"] for row in rows), 140 / 3_600_000)
        self.assertAlmostEqual(sum(row["gpu_kWh"] for row in rows), 280 / 3_600_000)
        self.assertAlmostEqual(sum(row["ram_kWh"] for row in rows), 42 / 3_600_000)
        self.assertAlmostEqual(sum(row["total_kWh"] for row in rows), 462 / 3_600_000)
        self.assertEqual(rows[0]["measurement_methods"]["ram_kWh"], "estimated_from_ram_usage")
        phase.stop()
        self.assertEqual(phase.payload("retrieval")["duration"], 6)

    def test_unavailable_hardware_and_counter_reset_do_not_become_zero(self):
        meter = Counters()
        meter.cpu = None
        meter.gpu = None
        phase = self.Phase(meter)
        phase.switch("retrieval")
        meter.advance(2)
        phase.stop()
        row = phase.payload("retrieval")
        self.assertIsNone(row["cpu_kWh"])
        self.assertIsNone(row["gpu_kWh"])
        self.assertIsNone(row["total_kWh"])
        self.assertGreater(row["ram_kWh"], 0)
        meter.cpu = 100
        meter.gpu = 100
        phase.switch("rerank")
        meter.advance(1)
        meter.gpu = 0
        meter.ram = None
        phase.stop()
        self.assertIsNone(phase.payload("rerank")["gpu_kWh"])
        self.assertIsNone(phase.payload("rerank")["ram_kWh"])
        self.assertIsNone(phase.payload("generation")["duration"])
        off = phase.payload("generation", "not_run")
        self.assertEqual(off["total_kWh"], 0)
        self.assertEqual(off["duration"], 0)

    def test_requests_do_not_share_state(self):
        meter = Counters()
        first, second = self.Phase(meter), self.Phase(meter)
        first.switch("retrieval")
        meter.advance(2)
        first.stop()
        second.switch("retrieval")
        meter.advance(3)
        second.stop()
        self.assertEqual(first.payload("retrieval")["duration"], 2)
        self.assertEqual(second.payload("retrieval")["duration"], 3)
        self.assertIsNot(first.stages, second.stages)

    def test_snapshot_missing_counters_and_cpu_packages_not_double_counted(self):
        service = object.__new__(self.power["PowerMeterService"])
        service.gpu_available = False
        service._get_ram_usage = Mock(return_value=8)
        with patch("builtins.open", side_effect=PermissionError), patch.object(self.power["time"], "perf_counter", return_value=5):
            self.assertEqual(service.phase_snapshot(), (5, None, None, 8))
        def read_package(path):
            if path.endswith("intel-rapl:2/energy_uj"):
                raise FileNotFoundError
            return mock_open(read_data="1000000")()
        with patch("builtins.open", side_effect=read_package) as reads:
            snap = service.phase_snapshot()
        self.assertEqual(snap[1], 2)
        self.assertEqual([call.args[0] for call in reads.call_args_list], [
            "/sys/class/powercap/intel-rapl:0/energy_uj",
            "/sys/class/powercap/intel-rapl:1/energy_uj",
            "/sys/class/powercap/intel-rapl:2/energy_uj",
        ])

    def test_reranker_success_failure_disabled_and_result_handling(self):
        namespace = runpy.run_path(str(SRC / "services/index_service.py"))
        for mode in ("success", "failure", "off", "disabled", "empty"):
            with self.subTest(mode=mode):
                meter = Counters()
                phase = self.Phase(meter)
                phase.switch("retrieval")
                meter.advance(2)
                service = object.__new__(namespace["IndexService"])
                service.reranker_service = Mock(enabled=mode != "disabled")
                def candidates(_):
                    meter.advance(1)
                    return [] if mode == "empty" else [{"title": "Title", "content": "Text"}]
                def execute(**kwargs):
                    meter.advance(3)
                    if mode == "failure":
                        raise RuntimeError("Model failure")
                    self.assertEqual(kwargs["documents"], ["Titel: Title\nText"])
                    return SimpleNamespace(results=[SimpleNamespace(index=0, relevance_score=0.9)],
                                           backend_name="test", model_path="model", runtime="cpu")
                def pack(chunks, request_id):
                    meter.advance(1)
                    self.assertEqual(chunks[0]["relevantChunks"], [])
                    self.assertEqual(chunks[0]["rerank_score"], 0.9)
                    return ["reranked"]
                service._build_rerank_candidates = Mock(side_effect=candidates)
                service.reranker_service.rerank_with_metadata.side_effect = execute
                service._build_sources_from_chunks = Mock(side_effect=pack)
                sources, duration, metadata = service._rerank_chunks("Q", ["normal"], "id", mode != "off", "ai_act_de", phase)
                meter.advance(2)
                phase.stop()
                expected = 5 if mode == "success" else 4 if mode == "failure" else 1 if mode == "empty" else 0
                self.assertEqual(duration, expected)
                self.assertEqual(metadata["duration_seconds"], expected)
                self.assertEqual(phase.payload("retrieval")["duration"], 4)
                self.assertEqual(sources, ["reranked"] if mode == "success" else ["normal"])
                if mode == "failure":
                    self.assertEqual(metadata["status"], "failed_fallback")
                    self.assertGreater(phase.payload("rerank", metadata["status"])["total_kWh"], 0)
                if mode in ("off", "disabled"):
                    self.assertEqual(phase.payload("rerank", metadata["status"])["total_kWh"], 0)
                    service.reranker_service.rerank_with_metadata.assert_not_called()

    def test_chat_stream_retrieval_only_and_generation_preserve_output(self):
        for generate in (False, True):
            for rerank in (False, True):
                with self.subTest(generate=generate, rerank=rerank):
                    meter = Counters()
                    power_module = module("services.power_meter_service", PowerMeterService=lambda: meter, PhasePowerMeter=self.Phase)
                    # Load the real message types but never connect to a model.
                    provider = module(
                        "agent.llm_provider", TEMPERATURE=0.2, CONTEXT_WINDOW=19000,
                        create_llm_client=Mock(side_effect=AssertionError("Unexpected client creation")),
                    )
                    with patch.object(sys, "path", [str(SRC), *sys.path]), patch.dict(sys.modules, {
                        "services.power_meter_service": power_module,
                        "agent.llm_provider": provider,
                    }):
                        namespace = runpy.run_path(str(SRC / "services/chat_service.py"))
                    service = object.__new__(namespace["ChatService"])
                    embedding = SimpleNamespace(model_for_dataset=lambda _: "Embedding", query_prefix_for_model=lambda _: "query: ",
                                                query_input_for_model=lambda query, _: "query: " + query)
                    async def query_index(**kwargs):
                        phase = kwargs["phase_meter"]
                        meter.advance(2)
                        if rerank:
                            phase.switch("rerank")
                            meter.advance(3)
                            phase.switch("retrieval")
                        meter.advance(1)
                        return ["Chunk"], 999, {"status": "completed" if rerank else "not_run", "applied": rerank}
                    service.index_service = SimpleNamespace(query_index=query_index, embedding_service=embedding)
                    async def sources(**kwargs):
                        self.assertEqual(kwargs["sources"], ["Chunk"])
                        yield 'data: ' + json.dumps({"type": "sources", "content": ["Chunk"]}) + '\n\n'
                    async def answer(messages, tools):
                        self.assertEqual(messages, [namespace["Message"](role="user", content="Prompt")])
                        self.assertEqual(tools, [])
                        meter.advance(5)
                        yield namespace["ContentChunk"](text="Unchanged answer")
                        # Provider timings must not replace the independently measured duration.
                        yield SimpleNamespace(timings=SimpleNamespace(eval_duration=999))
                    service.__yield_sources__ = sources
                    service.llm_client = SimpleNamespace(
                        model="test-model", stream_turn=Mock(side_effect=answer)
                    )
                    request = SimpleNamespace(prompt="Q", dataset="ai_act_de", use_rerank=rerank, skip_retrieval=False, generate_answer=generate)
                    async def collect():
                        return [json.loads(line[6:].strip()) async for line in service.chat(request, 1, object())]
                    events = asyncio.run(collect())
                    types = [event["type"] for event in events]
                    self.assertNotIn("error", types)
                    power = {event["type"]: event["content"] for event in events if event["type"].startswith("power_")}
                    self.assertEqual(power["power_prompt"]["duration"], 3)
                    self.assertEqual(power["power_rerank"]["duration"], 3 if rerank else 0)
                    self.assertEqual(power["power_response"]["duration"], 5 if generate else 0)
                    metadata = next(event["content"] for event in events if event["type"] == "metadata")
                    self.assertEqual(metadata["llm_model"], "test-model")
                    self.assertEqual(metadata["temperature"], 0.2)
                    self.assertEqual(metadata["context_window"], 19000)
                    self.assertEqual(metadata["llm_used"], generate)
                    self.assertEqual(metadata["rerank"]["applied"], rerank)
                    self.assertEqual(metadata["rerank"]["duration_seconds"], power["power_rerank"]["duration"])
                    self.assertLess(types.index("power_prompt"), types.index("sources"))
                    self.assertLess(types.index("power_rerank"), types.index("sources"))
                    if generate:
                        service.llm_client.stream_turn.assert_called_once()
                        self.assertEqual([event["content"] for event in events if event["type"] == "assistant"], ["Unchanged answer"])
                    else:
                        service.llm_client.stream_turn.assert_not_called()
                        self.assertNotIn("assistant", types)
                        self.assertEqual(power["power_response"]["status"], "not_run")


if __name__ == "__main__":
    unittest.main()
