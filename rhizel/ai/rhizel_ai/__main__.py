"""``python -m rhizel_ai`` (or ``rhizel-ai-worker``): run the AI worker until SIGINT/SIGTERM."""

from __future__ import annotations

import argparse
import asyncio
import logging
import signal

from .client import InternalApi
from .config import Settings
from .worker import Worker


async def _main(once: bool) -> int:
    settings = Settings.from_env()
    api = InternalApi(settings.rhizel_url, settings.service_token, settings.worker_id)
    worker = Worker(settings, api)
    logging.getLogger("rhizel_ai").info("worker %s serving %s from %s", settings.worker_id, ",".join(settings.agents), settings.rhizel_url)
    try:
        if once:
            run_id = await worker.run_once(wait_seconds=settings.poll_seconds)
            logging.getLogger("rhizel_ai").info("processed %s", run_id or "nothing (queue empty)")
            return 0
        stop = asyncio.Event()
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGINT, signal.SIGTERM):
            loop.add_signal_handler(sig, stop.set)
        await worker.run_forever(stop)
        return 0
    finally:
        await api.aclose()


def main() -> None:
    parser = argparse.ArgumentParser(description="Rhizel AI worker")
    parser.add_argument("--once", action="store_true", help="process at most one run, then exit")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    logging.getLogger("httpx").setLevel(logging.WARNING)  # one line per request is too noisy
    raise SystemExit(asyncio.run(_main(args.once)))


if __name__ == "__main__":
    main()
