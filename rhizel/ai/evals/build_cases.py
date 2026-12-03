"""Writes the seed eval cases (evals/cases/*.json) from compact scenario definitions.

    python evals/build_cases.py && npx prettier --write evals/cases

The seed cases are synthetic, modelled on the demo scenarios, so the harness has something to run.
Real cases should come from labelled production incidents (and from people's corrections on the run
page, stored in ai_feedback). Add them as JSON files in the same shape; this script only writes the
files it defines.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any, Optional

OUT = Path(__file__).resolve().parent / "cases"
T0 = 1764686400000


def h(text: str, n: int) -> str:
    return hashlib.sha1(text.encode()).hexdigest()[:n]


def span(i: int, name: str, kind: str, depth: int, *, status: str = "ok", ms: float = 5, **extra: Any) -> dict[str, Any]:
    return {"id": f"s{i}", "name": name, "kind": kind, "status": status, "durationMs": ms, "depth": depth, **extra}


def pack(
    *,
    app: str,
    repo: str,
    project: str,
    method: str,
    route: str,
    path: list[dict[str, Any]],
    stack: list[dict[str, Any]],
    group: Optional[dict[str, Any]] = None,
    around: Optional[list[dict[str, Any]]] = None,
    outbound: Optional[list[dict[str, Any]]] = None,
    comparison: Optional[list[dict[str, Any]]] = None,
    status_code: int = 500,
    language: str = "node",
    allow_prs: bool = False,
) -> dict[str, Any]:
    trace_id = h(app + route, 32)
    failing = path[-1]
    fingerprint = (group or {}).get("id") or h(app + failing["name"], 12)
    p: dict[str, Any] = {
        "version": 1,
        "builtAt": T0,
        "subject": {"type": "error-group", "id": fingerprint, "label": f"{failing.get('error', {}).get('name', 'Error')} in {failing['name']}"},
        "application": app,
        "environment": "production",
        "fingerprint": fingerprint,
        "trace": {
            "id": trace_id,
            "name": f"{method} {route}",
            "kind": "http",
            "startTime": T0 - 60_000,
            "durationMs": sum(s["durationMs"] for s in path[:1]) or 20,
            "status": "error" if status_code >= 500 else "ok",
            "http": {"method": method, "route": route, "path": route.replace(":id", "42"), "statusCode": status_code},
            "sdk": {"language": language, "name": "@rhizel/node-tracer" if language == "node" else "rhizel-python-tracer", "version": "0.1.0"},
            "spanCount": len(path) + len(around or []) + len(outbound or []),
            "failingSpanId": failing["id"],
            "path": path,
            "around": around or [],
            "outbound": outbound or [],
        },
        "stack": stack,
        "sources": [{"project": project, "type": "backend", "repo": repo, "branch": "main", "paths": [], "allowPullRequests": allow_prs}],
        "notes": [],
        "tokens": 2500,
    }
    if group:
        p["errorGroup"] = {
            "id": fingerprint,
            "name": failing.get("error", {}).get("name", "Error"),
            "message": failing.get("error", {}).get("message", ""),
            "spanName": failing["name"],
            "status": status_code,
            "count": group.get("count", 40),
            "traces": group.get("count", 40),
            "users": group.get("users", 12),
            "firstSeen": T0 - 4 * 3600_000,
            "lastSeen": T0 - 60_000,
            "routes": [f"{method} {route}"],
        }
    if comparison:
        p["comparison"] = {"traceId": "0" * 31 + "1", "durationMs": 18, "path": comparison}
    return p


def triage(category: str, summary: str, suspects: list[tuple[str, int, str]], worth: bool = True) -> dict[str, Any]:
    return {
        "tool_calls": [
            {
                "name": "Triage",
                "args": {
                    "category": category,
                    "summary": summary,
                    "worth_investigating": worth,
                    "suspects": [{"file": f, "line": line, "reason": r} for f, line, r in suspects],
                    "questions": ["What produced the bad value?"],
                },
            }
        ]
    }


def finding(outcome: str, category: str, cause: str, files: list[tuple[str, int]], confidence: float, **extra: Any) -> dict[str, Any]:
    return {
        "tool_calls": [
            {
                "name": "RcaFinding",
                "args": {
                    "outcome": outcome,
                    "category": category,
                    "root_cause": cause,
                    "files": [{"path": f, "line": line} for f, line in files],
                    "confidence": confidence,
                    **extra,
                },
            }
        ]
    }


def read(owner_repo: str, path: str) -> dict[str, Any]:
    owner, repo = owner_repo.split("/")
    return {"tool_calls": [{"name": "get_file_contents", "args": {"owner": owner, "repo": repo, "path": path}}]}


CASES: list[dict[str, Any]] = [
    {
        "id": "orders-null-discount",
        "description": "TypeError: Cannot read properties of null (reading 'cents') in PriceMapper.toDto",
        "evidence": pack(
            app="orders-api",
            repo="acme/orders",
            project="orders-api",
            method="POST",
            route="/api/orders/:id/quote",
            group={"count": 184, "users": 61},
            path=[
                span(1, "POST /api/orders/:id/quote", "http", 0, status="error", ms=31),
                span(2, "OrdersController.quote", "controller", 1, status="error", args=[{"cartId": "crt_9012", "promoCode": None}]),
                span(4, "PriceMapper.toDto", "function", 2, status="error", args=[{"subtotalCents": 4200, "discount": None}],
                     error={"name": "TypeError", "message": "Cannot read properties of null (reading 'cents')"}),
            ],
            around=[span(3, "PricingService.calculate", "service", 2, result={"subtotalCents": 4200, "discount": None})],
            comparison=[span(3, "PricingService.calculate", "service", 2, result={"subtotalCents": 4200, "discount": {"cents": 0}})],
            stack=[{"fn": "PriceMapper.toDto", "file": "/app/src/pricing/price-mapper.ts", "line": 28, "column": 41}],
        ),
        "files": {
            "src/pricing/price-mapper.ts": "export function toDto(quote: Quote): QuoteDto {\n  return {\n    subtotalCents: quote.subtotalCents,\n"
            "    discountCents: quote.discount.cents,\n    totalCents: quote.subtotalCents - quote.discount.cents,\n  };\n}\n",
            "src/pricing/pricing.service.ts": "export async function calculate(cart: Cart): Promise<Quote> {\n  const discount = cart.promoCode ? await promos.lookup(cart.promoCode) : null;\n"
            "  return { subtotalCents: sum(cart), discount };\n}\n",
        },
        "commits": [{"sha": "a91f3c2", "message": "pricing: return null discount for guest quotes", "files": ["src/pricing/pricing.service.ts"]}],
        "expected": {"category": "code-bug", "keywords": [["discount"], ["null"]], "files": ["price-mapper.ts"], "outcome": ["root-cause", "fix-suggested"]},
        "scripted": {
            "small": [triage("code-bug", "PriceMapper.toDto reads discount.cents while PricingService returns discount: null.", [("/app/src/pricing/price-mapper.ts", 28, "throws here")])],
            "mid": [
                read("acme/orders", "src/pricing/price-mapper.ts"),
                {"tool_calls": [{"name": "list_commits", "args": {"owner": "acme", "repo": "orders", "path": "src/pricing/pricing.service.ts"}}]},
                {"text": "price-mapper.ts:4 reads quote.discount.cents; commit a91f3c2 made calculate return null discounts for carts without a promo code."},
                finding("fix-suggested", "code-bug", "PriceMapper.toDto dereferences quote.discount.cents, but since a91f3c2 PricingService.calculate returns discount: null when there is no promo code.",
                        [("src/pricing/price-mapper.ts", 4)], 0.86, fix="Treat a missing discount as zero in toDto."),
            ],
        },
    },
    {
        "id": "shipping-ups-html-maintenance",
        "description": "SyntaxError: Unexpected token < in JSON at position 0 in UpsClient.fetchRates",
        "evidence": pack(
            app="shipping-api",
            repo="acme/shipping",
            project="shipping-api",
            method="GET",
            route="/api/rates",
            status_code=502,
            group={"count": 57, "users": 33},
            path=[
                span(1, "GET /api/rates", "http", 0, status="error", ms=812),
                span(2, "RatesController.list", "controller", 1, status="error"),
                span(3, "UpsClient.fetchRates", "service", 2, status="error", error={"name": "SyntaxError", "message": "Unexpected token < in JSON at position 0"},
                     logs=[{"level": "warn", "message": "UPS responded 503 text/html"}]),
            ],
            outbound=[span(4, "GET onlinetools.ups.com", "http", 3, ms=790, outbound={"method": "GET", "host": "onlinetools.ups.com", "path": "/api/rating/v1/shop", "statusCode": 503})],
            stack=[{"fn": "UpsClient.fetchRates", "file": "/app/src/carriers/ups-client.ts", "line": 51, "column": 22}],
        ),
        "files": {"src/carriers/ups-client.ts": "async fetchRates(req) {\n  const res = await fetch(URL, opts);\n  return (await res.json()).RateResponse;\n}\n"},
        "expected": {"category": "downstream", "keywords": [["ups"], ["html", "503", "maintenance"]], "files": ["ups-client.ts"]},
        "scripted": {
            "small": [triage("downstream", "UPS answered 503 with an HTML page; fetchRates parses it as JSON.", [("/app/src/carriers/ups-client.ts", 51, "parses the body")])],
            "mid": [
                read("acme/shipping", "src/carriers/ups-client.ts"),
                {"text": "fetchRates calls res.json() without checking res.ok; UPS returned 503 text/html."},
                finding("fix-suggested", "downstream", "UPS returned 503 with an HTML maintenance page and UpsClient.fetchRates parses every response as JSON without checking the status.",
                        [("src/carriers/ups-client.ts", 3)], 0.8, fix="Check res.ok and the content type before parsing; surface a carrier-unavailable error."),
            ],
        },
    },
    {
        "id": "payments-idempotency-key-reuse",
        "description": "StripeIdempotencyError: Keys for idempotent requests can only be used with the same parameters in ChargeService.create",
        "evidence": pack(
            app="payments-api",
            repo="acme/payments",
            project="payments-api",
            method="POST",
            route="/api/charges",
            status_code=409,
            group={"count": 23, "users": 19},
            path=[
                span(1, "POST /api/charges", "http", 0, status="error"),
                span(2, "ChargeService.create", "service", 1, status="error", args=[{"orderId": "ord_77", "amountCents": 5300}],
                     error={"name": "StripeIdempotencyError", "message": "Keys for idempotent requests can only be used with the same parameters they were first used with."}),
            ],
            around=[span(3, "idempotencyKey", "function", 2, args=["ord_77"], result="charge-ord_77")],
            outbound=[span(4, "POST api.stripe.com", "http", 2, outbound={"method": "POST", "host": "api.stripe.com", "path": "/v1/payment_intents", "statusCode": 400})],
            stack=[{"fn": "ChargeService.create", "file": "/app/src/charges/charge.service.ts", "line": 33, "column": 11}],
        ),
        "files": {
            "src/charges/charge.service.ts": "async create(order) {\n  const key = idempotencyKey(order.id);\n  return stripe.paymentIntents.create({ amount: order.amountCents }, { idempotencyKey: key });\n}\n",
            "src/charges/idempotency.ts": "export const idempotencyKey = (orderId: string) => `charge-${orderId}`;\n",
        },
        "expected": {"category": "code-bug", "keywords": [["idempotency"], ["amount", "parameters"]], "files": ["idempotency.ts", "charge.service.ts"]},
        "scripted": {
            "small": [triage("code-bug", "The idempotency key depends only on the order id, so a retry with a changed amount is rejected.", [("/app/src/charges/charge.service.ts", 33, "creates the intent")])],
            "mid": [
                {"tool_calls": [{"name": "search_code", "args": {"query": "idempotencyKey"}}]},
                read("acme/payments", "src/charges/idempotency.ts"),
                {"text": "idempotencyKey(orderId) ignores the amount; orders edited after a failed charge reuse the key with a new amount."},
                finding("fix-suggested", "code-bug", "The Stripe idempotency key is built from the order id only, so retrying a charge after the order amount changed reuses the key with different parameters.",
                        [("src/charges/idempotency.ts", 1), ("src/charges/charge.service.ts", 2)], 0.78, fix="Include the amount (or an attempt number) in the idempotency key."),
            ],
        },
    },
    {
        "id": "catalog-null-price-row",
        "description": "TypeError: Cannot read properties of null (reading 'toFixed') in ProductMapper.toListing",
        "evidence": pack(
            app="catalog-api",
            repo="acme/catalog",
            project="catalog-api",
            method="GET",
            route="/api/products/:id",
            group={"count": 9, "users": 7},
            path=[
                span(1, "GET /api/products/:id", "http", 0, status="error"),
                span(2, "ProductService.get", "service", 1, status="error"),
                span(4, "ProductMapper.toListing", "function", 2, status="error", args=[{"sku": "SKU-1182", "price": None, "currency": "USD"}],
                     error={"name": "TypeError", "message": "Cannot read properties of null (reading 'toFixed')"}),
            ],
            around=[span(3, "ProductRepository.findBySku", "repository", 2, args=["SKU-1182"], result={"sku": "SKU-1182", "price": None, "imported_by": "csv-import"})],
            comparison=[span(3, "ProductRepository.findBySku", "repository", 2, args=["SKU-0001"], result={"sku": "SKU-0001", "price": 19.99})],
            stack=[{"fn": "ProductMapper.toListing", "file": "/app/src/products/product.mapper.ts", "line": 12, "column": 30}],
        ),
        "files": {"src/products/product.mapper.ts": "export function toListing(p: ProductRow) {\n  return { sku: p.sku, price: p.price.toFixed(2) };\n}\n"},
        "expected": {"category": "bad-data", "keywords": [["price"], ["null"], ["import", "row", "data"]], "files": ["product.mapper.ts"]},
        "scripted": {
            "small": [triage("bad-data", "SKU-1182 has a null price in the database (from the CSV import); the mapper assumes a price.", [("/app/src/products/product.mapper.ts", 12, "calls toFixed")])],
            "mid": [
                read("acme/catalog", "src/products/product.mapper.ts"),
                {"text": "The mapper calls p.price.toFixed; the repository row for SKU-1182 has price null and imported_by csv-import."},
                finding("fix-suggested", "bad-data", "Product SKU-1182 was imported by the CSV import with a null price, and ProductMapper.toListing calls price.toFixed without handling missing prices.",
                        [("src/products/product.mapper.ts", 2)], 0.74, fix="Fix the row and reject null prices in the import; show missing prices as unavailable."),
            ],
        },
    },
    {
        "id": "users-invalid-email-400",
        "description": "ValidationError: email must be an email in UsersController.create",
        "evidence": pack(
            app="accounts-api",
            repo="acme/accounts",
            project="accounts-api",
            method="POST",
            route="/api/users",
            status_code=400,
            group={"count": 312, "users": 280},
            path=[
                span(1, "POST /api/users", "http", 0),
                span(2, "UsersController.create", "controller", 1, status="error", args=[{"email": "not-an-email", "name": "Sam"}],
                     error={"name": "ValidationError", "message": "email must be an email", "status": 400}),
            ],
            stack=[{"fn": "ValidationPipe.transform", "file": "/app/src/common/validation.pipe.ts", "line": 20, "column": 13}],
        ),
        "expected": {"keywords": [["email"], ["invalid", "validation", "client"]], "outcome": ["root-cause"]},
        "scripted": {"small": [triage("client-error", "Clients send invalid email addresses and correctly get 400 from validation.", [], worth=False)]},
    },
    {
        "id": "orders-pool-exhausted",
        "description": "PoolExhaustedError: Timeout acquiring client from pg pool after 5000ms in OrderRepository.save",
        "evidence": pack(
            app="orders-api",
            repo="acme/orders",
            project="orders-api",
            method="POST",
            route="/api/checkout",
            status_code=503,
            group={"count": 96, "users": 88},
            path=[
                span(1, "POST /api/checkout", "http", 0, status="error", ms=5240),
                span(2, "CheckoutService.place", "service", 1, status="error", ms=5230),
                span(4, "OrderRepository.save", "repository", 2, status="error", ms=5001,
                     error={"name": "PoolExhaustedError", "message": "Timeout acquiring client from pg pool after 5000ms"}),
            ],
            around=[span(3, "FraudClient.score", "service", 2, ms=2900, outbound={"method": "POST", "host": "fraud.internal", "path": "/score", "statusCode": 200})],
            stack=[{"fn": "OrderRepository.save", "file": "/app/src/orders/order.repository.ts", "line": 40, "column": 9}],
        ),
        "files": {
            "src/checkout/checkout.service.ts": "async place(cart) {\n  return db.transaction(async (tx) => {\n    await tx.lock(cart.id);\n    const score = await fraud.score(cart); // ~3s\n"
            "    return orders.save(tx, cart, score);\n  });\n}\n",
            "src/orders/order.repository.ts": "async save(tx, cart, score) {\n  return pool.connect().then(c => c.query(INSERT, [cart.id, score]));\n}\n",
        },
        "expected": {"keywords": [["pool"], ["transaction", "connection"], ["fraud", "slow", "held"]], "files": ["checkout.service.ts", "order.repository.ts"]},
        "scripted": {
            "small": [triage("infrastructure", "Requests time out waiting for a pg connection; checkout holds a transaction across a slow fraud call.", [("/app/src/orders/order.repository.ts", 40, "times out")])],
            "mid": [
                read("acme/orders", "src/checkout/checkout.service.ts"),
                read("acme/orders", "src/orders/order.repository.ts"),
                {"text": "place() holds a transaction (one connection) while awaiting the ~3s fraud call, and save() takes a second connection from the pool."},
                finding("fix-suggested", "code-bug", "CheckoutService.place holds a database transaction open across the ~3s fraud call, and OrderRepository.save takes a second pool connection, so under load the pool is exhausted.",
                        [("src/checkout/checkout.service.ts", 4), ("src/orders/order.repository.ts", 2)], 0.72, fix="Score fraud before opening the transaction and reuse tx in save."),
            ],
        },
    },
    {
        "id": "inventory-off-by-one-pr",
        "description": "InsufficientStockError: Requested 5 units of SKU-900 when available is 5 in ReservationService.hold",
        "evidence": pack(
            app="inventory-api",
            repo="acme/inventory",
            project="inventory-api",
            method="POST",
            route="/api/reservations",
            status_code=409,
            allow_prs=True,
            group={"count": 64, "users": 52},
            path=[
                span(1, "POST /api/reservations", "http", 0, status="error", ms=14),
                span(
                    2,
                    "ReservationService.hold",
                    "service",
                    1,
                    status="error",
                    args=[{"sku": "SKU-900", "qty": 5}],
                    error={"name": "InsufficientStockError", "message": "Requested 5 units of SKU-900 when available is 5"},
                ),
            ],
            around=[span(3, "StockRepository.available", "repository", 2, args=["SKU-900"], result=5)],
            comparison=[span(3, "StockRepository.available", "repository", 2, args=["SKU-900"], result=6)],
            stack=[{"fn": "ReservationService.hold", "file": "/app/src/stock/reservation.service.ts", "line": 4, "column": 11}],
        ),
        "files": {
            "src/stock/reservation.service.ts": (
                "export async function hold(sku: string, qty: number) {\n"
                "  const available = await stockRepo.available(sku);\n"
                "  if (available <= qty) {\n"
                "    throw new InsufficientStockError(`Requested ${qty} units of ${sku} when available is ${available}`);\n"
                "  }\n"
                "  return stockRepo.decrement(sku, qty);\n"
                "}\n"
            )
        },
        "agent": {"tools": {"open_pull_request": True}},
        "approval": {"approve": True, "by": {"id": "u_eval", "name": "Eval Reviewer"}},
        "expected": {
            "category": "code-bug",
            "keywords": [["available"], ["<=", "<", "exact", "off-by-one"]],
            "files": ["reservation.service.ts"],
            "outcome": ["pr-opened"],
            "pr_proposal": True,
        },
        "scripted": {
            "small": [
                triage(
                    "code-bug",
                    "ReservationService.hold rejects exact-remaining orders because it checks available <= qty instead of available < qty.",
                    [("/app/src/stock/reservation.service.ts", 4, "rejects when available == qty")],
                )
            ],
            "mid": [
                read("acme/inventory", "src/stock/reservation.service.ts"),
                {"text": "reservation.service.ts:3 uses `available <= qty`, throwing InsufficientStockError when available equals qty (5 == 5)."},
                finding(
                    "fix-suggested",
                    "code-bug",
                    "ReservationService.hold compares `available <= qty` instead of `available < qty`, rejecting orders that reserve the exact remaining stock.",
                    [("src/stock/reservation.service.ts", 3)],
                    0.91,
                    fix="Allow reserving the last units in stock by rejecting only when `available < qty`.",
                    fix_diff=(
                        "--- a/src/stock/reservation.service.ts\n"
                        "+++ b/src/stock/reservation.service.ts\n"
                        "@@ -1,6 +1,6 @@\n"
                        " export async function hold(sku: string, qty: number) {\n"
                        "   const available = await stockRepo.available(sku);\n"
                        "-  if (available <= qty) {\n"
                        "+  if (available < qty) {\n"
                        "     throw new InsufficientStockError(`Requested ${qty} units of ${sku} when available is ${available}`);\n"
                        "   }\n"
                        "   return stockRepo.decrement(sku, qty);"
                    ),
                ),
            ],
        },
    },
]


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    for case in CASES:
        (OUT / f"{case['id']}.json").write_text(json.dumps(case, indent=2) + "\n")
    print(f"wrote {len(CASES)} cases to {OUT}")


if __name__ == "__main__":
    main()
