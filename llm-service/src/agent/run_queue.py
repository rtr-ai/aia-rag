import asyncio
import os
from typing import AsyncIterator, List

AGENT_MAX_CONCURRENT_RUNS = int(os.getenv("AGENT_MAX_CONCURRENT_RUNS", "1"))


class RunQueue:
    def __init__(self, max_running: int = AGENT_MAX_CONCURRENT_RUNS):
        self._max_running = max_running
        self._running = 0
        self._waiting: List[asyncio.Event] = []

    async def wait_for_slot(self) -> AsyncIterator[int]:
        """Yields the 1-based queue position whenever it changes while waiting and
        returns once a slot is taken; the caller must call release() afterwards."""
        wakeup = asyncio.Event()
        self._waiting.append(wakeup)
        try:
            reported = 0
            while True:
                wakeup.clear()
                position = self._waiting.index(wakeup) + 1
                if self._running + position <= self._max_running:
                    self._running += 1
                    return
                if position != reported:
                    reported = position
                    yield position
                await wakeup.wait()
        finally:
            self._waiting.remove(wakeup)
            self._notify()

    def release(self) -> None:
        self._running -= 1
        self._notify()

    def _notify(self) -> None:
        for wakeup in self._waiting:
            wakeup.set()
