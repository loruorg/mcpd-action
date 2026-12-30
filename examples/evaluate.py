"""Asks the agent each question of questions.jsonl and scores the answers."""

import json
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

from support_agent import answer, mcpd

DATASET = "order-questions"


def send(path: str, body: object) -> None:
    headers = {"content-type": "application/json"}
    if mcpd.api_key:
        headers["authorization"] = f"Bearer {mcpd.api_key}"
    request = urllib.request.Request(f"{mcpd.endpoint}/v1/api/{path}", json.dumps(body).encode(), headers)
    urllib.request.urlopen(request, timeout=30).close()


cases = [json.loads(line) for line in Path(__file__).with_name("questions.jsonl").read_text().splitlines()]
send("datasets", {
    "dataset_id": DATASET,
    "name": "Questions about orders",
    "item_count": 0,
    "created_at": datetime.now(timezone.utc).isoformat(),
    "correlation": {"project": mcpd.project},
})
send(f"datasets/{DATASET}/items", [{"dataset_id": DATASET, **case} for case in cases])

results = mcpd.run_experiment(DATASET, answer, name="support_agent", scorers=["exact_match"])
for scorer in results.scorers:
    print(f"{scorer.scorer_id}: {scorer.mean:.2f} over {scorer.n} answers")
mcpd.shutdown()
