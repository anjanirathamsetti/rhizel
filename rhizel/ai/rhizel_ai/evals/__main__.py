"""``python -m rhizel_ai.evals``: run the RCA eval set and print accuracy, cost, cache-hit rate and latency.

    python -m rhizel_ai.evals                      # scripted models (free; what CI runs)
    python -m rhizel_ai.evals --models bifrost     # real models through Bifrost (costs money; needs BIFROST_*)
    python -m rhizel_ai.evals --only orders --out evals/results/run.json --min-accuracy 0.8
"""

from __future__ import annotations

import argparse
import asyncio
import sys
import time
from pathlib import Path

from ..config import Settings
from ..runtime.providers import bifrost_models
from .harness import CASES_DIR, load_cases, report, run_case, summarize, to_json


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="python -m rhizel_ai.evals", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--cases", type=Path, default=CASES_DIR, help="directory of case JSON files")
    p.add_argument("--models", choices=["scripted", "bifrost"], default="scripted")
    p.add_argument("--only", help="regex on case ids")
    p.add_argument("--out", type=Path, help="write full results as JSON (default: evals/results/<time>.json for bifrost runs)")
    p.add_argument("--min-accuracy", type=float, default=0.0, help="exit 1 when accuracy is below this")
    args = p.parse_args(argv)

    cases = load_cases(args.cases, args.only)
    if not cases:
        print("no cases matched", file=sys.stderr)
        return 2
    models = None
    if args.models == "bifrost":
        settings = Settings.from_env()
        if not settings.bifrost_base_url or not settings.bifrost_virtual_key:
            print("BIFROST_BASE_URL and BIFROST_VIRTUAL_KEY must be set for --models bifrost", file=sys.stderr)
            return 2
        models = bifrost_models(settings)

    async def run_all():
        return [await run_case(c, models) for c in cases]

    results = asyncio.run(run_all())
    summary = summarize(results)
    print(report(results, summary))
    out = args.out or (Path("evals/results") / f"{time.strftime('%Y%m%d-%H%M%S')}-{args.models}.json" if args.models == "bifrost" else None)
    if out:
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(to_json(results, summary, args.models))
        print(f"\nresults written to {out}")
    return 1 if summary["accuracy"] < args.min_accuracy else 0


if __name__ == "__main__":
    raise SystemExit(main())
