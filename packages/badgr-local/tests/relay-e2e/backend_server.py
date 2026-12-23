"""Starts the REAL backend relay (node_relay.py + node_routes.py) on a loopback port with an in-memory store and two
fake accounts, for relay-e2e.mjs. Not a deployment: no database, no providers, nothing billable.

    BADGR_TEST_REAL_STACK=1 python backend_server.py <port>      (needs fastapi, uvicorn, httpx, redis, sqlalchemy, python-dotenv)
Accounts: bearer `tok-owner` is user "owner", `tok-other` is user "other". GET /__age/<node_id> makes a node look offline.
"""
import os
import sys
import time

os.environ["BADGR_TEST_REAL_STACK"] = "1"
BACKEND = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "..", "..", "backend"))
sys.path.insert(0, BACKEND)

import conftest  # noqa: E402,F401  (the backend test stubs for packages this check does not need)
import uvicorn  # noqa: E402
from fastapi import FastAPI  # noqa: E402

import customer_node_registry as registry  # noqa: E402
import node_relay  # noqa: E402
import node_routes  # noqa: E402
from test_node_relay import FakeRedis, _require_user_stub  # noqa: E402

registry.redis_client = FakeRedis()
app = FastAPI()
app.include_router(node_routes.router)
app.include_router(node_relay.router)
app.dependency_overrides[node_relay._require_user] = _require_user_stub


@app.get("/__age/{node_id}")
def age(node_id: str):
    registry.redis_client.hset(registry._node_key(node_id), mapping={"last_heartbeat": time.time() - 500})
    return {"aged": node_id}


if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=int(sys.argv[1]), log_level="error")
