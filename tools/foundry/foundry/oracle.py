"""Oracle client: one `vite-node oracle/src/server.ts` process per run, requests and answers are JSON lines."""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path
from typing import Any

FOUNDRY_DIR = Path(__file__).resolve().parent.parent
REPO_ROOT = FOUNDRY_DIR.parent.parent
SERVER = FOUNDRY_DIR / "oracle" / "src" / "server.ts"


class OracleError(RuntimeError):
    pass


class Oracle:
    def __init__(self) -> None:
        vite_node = REPO_ROOT / "node_modules" / ".bin" / "vite-node"
        command = [str(vite_node)] if vite_node.exists() else [shutil.which("npx") or "npx", "vite-node"]
        self.process = subprocess.Popen(
            [*command, str(SERVER)], cwd=REPO_ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, bufsize=1
        )
        self.calls = 0

    def request(self, payload: dict[str, Any]) -> Any:
        assert self.process.stdin and self.process.stdout
        self.process.stdin.write(json.dumps(payload) + "\n")
        self.process.stdin.flush()
        line = self.process.stdout.readline()
        if not line:
            raise OracleError("oracle process exited")
        answer = json.loads(line)
        self.calls += 1
        if not answer["ok"]:
            raise OracleError(answer["error"])
        return answer["result"]

    def probe(self, class_id: str) -> dict[str, Any]:
        return self.request({"op": "probe", "classId": class_id})

    def evaluate(self, class_id: str, skeleton: dict[str, Any], validate: bool = True, ascii: bool = False) -> dict[str, Any]:
        return self.request({"op": "evaluate", "classId": class_id, "skeleton": skeleton, "validate": validate, "ascii": ascii})

    def close(self) -> None:
        if self.process.stdin:
            self.process.stdin.close()
        self.process.wait(timeout=30)

    def __enter__(self) -> "Oracle":
        return self

    def __exit__(self, *_: object) -> None:
        self.close()
