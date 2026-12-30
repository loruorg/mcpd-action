"""Runs an agent over a dataset that the repository holds, and scores the answers."""

import json
import os
import urllib.request
from datetime import datetime, timezone

from mcpd import Mcpd

mcpd = Mcpd()


def post(path: str, body: object) -> None:
    request = urllib.request.Request(
        f"{mcpd.endpoint}/v1/api/{path}",
        json.dumps(body).encode(),
        {"content-type": "application/json", **({"authorization": f"Bearer {mcpd.api_key}"} if mcpd.api_key else {})},
    )
    urllib.request.urlopen(request, timeout=30).close()


post("datasets", {
    "dataset_id": "orders", "name": "Orders", "item_count": 0,
    "created_at": datetime.now(timezone.utc).isoformat(), "correlation": {"project": mcpd.project},
})
post("datasets/orders/items", [
    {"item_id": f"order-{number}", "dataset_id": "orders", "input": number, "expected": f"Order {number} is on its way."}
    for number in range(24)
])

# WRONG makes the first answers wrong, to see the comparison fail.
wrong = int(os.environ.get("WRONG", "0"))
results = mcpd.run_experiment(
    "orders",
    lambda number: "I do not know." if number < wrong else f"Order {number} is on its way.",
    name="order_agent",
    scorers=["exact_match"],
)
for scorer in results.scorers:
    print(f"{scorer.scorer_id}: {scorer.mean:.2f} over {scorer.n}")
mcpd.shutdown()
