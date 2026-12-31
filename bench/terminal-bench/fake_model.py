"""An Anthropic endpoint that costs nothing, to try the harness without a model.

It plays one short job for whoever asks: a request that carries a shell tool
gets, in order, a command that writes FAKE_FILE in the working directory, then,
for a card of the board, the commit and the delivery, then a closing sentence.
Which step comes next is read from the conversation itself, so any number of
sessions can ask at once. The usage it declares is fixed, which is what lets a
test compare the tokens the server reports with the ones really answered.

Run:  fake_model.py [--host 127.0.0.1] [--port 0] [--log FILE]
Prints {"url": ...} once it listens. --log gets one JSON line per answer.
"""
from __future__ import annotations

import argparse
import json
import re
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

FAKE_COMMAND = "printf 'Hello, world!\\n' > hello.txt"
USAGE = {"input_tokens": 7, "cache_read_input_tokens": 900, "cache_creation_input_tokens": 100, "output_tokens": 20}
CARD = re.compile(r"exclusive owner of task `([^`]+)`")


def steps(body: dict) -> list[tuple[str, dict]]:
    """The tool calls this conversation is owed, in order; none without a shell."""
    names = [t.get("name", "") for t in body.get("tools") or []]
    shell = next((n for n in names if n.lower() == "bash"), None)
    if not shell:
        return []
    out = [(shell, {"command": FAKE_COMMAND, "description": "Write the file"})]
    card = CARD.search(json.dumps(body.get("messages")))
    if card:
        out.append((shell, {"command": "git add -A && git commit -qm 'Write hello.txt'", "description": "Commit"}))
        deliver = next((n for n in names if n.endswith("update_task")), "mcp__topics__update_task")
        out.append((deliver, {"task_id": card.group(1), "status": "review", "summary": (
            "**Cosa e perché** hello.txt is written.\n**Prova** cat hello.txt, exit 0.\n"
            "**Come verificarlo tu** none is needed.\n**Rischio e come si annulla** revert.\n"
            "**Decisione** nessuna: atterra da sola")}))
    return out


def answer(body: dict) -> dict:
    owed = steps(body)
    done = sum(1 for m in body.get("messages") or [] if isinstance(m.get("content"), list)
               for b in m["content"] if b.get("type") == "tool_result")
    if done < len(owed):
        name, args = owed[done]
        content = [{"type": "tool_use", "id": f"toolu_{done:020d}", "name": name, "input": args}]
        stop = "tool_use"
    else:
        content, stop = [{"type": "text", "text": "Done."}], "end_turn"
    return {"id": f"msg_{id(body):020d}", "type": "message", "role": "assistant", "model": body.get("model"),
            "content": content, "stop_reason": stop, "stop_sequence": None, "usage": dict(USAGE)}


def events(message: dict) -> str:
    out = [{"type": "message_start", "message": {**message, "content": [], "stop_reason": None}}]
    for n, block in enumerate(message["content"]):
        if block["type"] == "tool_use":
            start = {**block, "input": {}}
            delta = {"type": "input_json_delta", "partial_json": json.dumps(block["input"])}
        else:
            start, delta = {"type": "text", "text": ""}, {"type": "text_delta", "text": block["text"]}
        out += [{"type": "content_block_start", "index": n, "content_block": start},
                {"type": "content_block_delta", "index": n, "delta": delta},
                {"type": "content_block_stop", "index": n}]
    out += [{"type": "message_delta", "delta": {"stop_reason": message["stop_reason"], "stop_sequence": None},
             "usage": message["usage"]}, {"type": "message_stop"}]
    return "".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in out)


def serve(host: str = "127.0.0.1", port: int = 0, log: str | None = None) -> ThreadingHTTPServer:
    lock = threading.Lock()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def _send(self, kind: str, text: str) -> None:
            data = text.encode()
            self.send_response(200)
            self.send_header("content-type", kind)
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            self._send("application/json", "{}")

        do_HEAD = do_GET

        def do_POST(self):
            raw = self.rfile.read(int(self.headers.get("content-length") or 0))
            path = self.path.split("?")[0]
            if path.endswith("/count_tokens"):
                return self._send("application/json", '{"input_tokens": 1000}')
            if not path.endswith("/v1/messages"):
                return self._send("application/json", "{}")
            body = json.loads(raw or b"{}")
            message = answer(body)
            if log:
                system = body.get("system") or ""
                line = {"model": body.get("model"), "shell": bool(steps(body)), "stop": message["stop_reason"],
                        "system_chars": len(system if isinstance(system, str) else "".join(b.get("text", "") for b in system)),
                        "message_chars": len(json.dumps(body.get("messages"))),
                        "effort": (body.get("output_config") or {}).get("effort"), "usage": message["usage"]}
                with lock, open(log, "a") as f:
                    f.write(json.dumps(line) + "\n")
            if body.get("stream"):
                self._send("text/event-stream", events(message))
            else:
                self._send("application/json", json.dumps(message))

    return ThreadingHTTPServer((host, port), Handler)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=0)
    ap.add_argument("--log")
    a = ap.parse_args()
    server = serve(a.host, a.port, a.log)
    print(json.dumps({"url": f"http://{a.host}:{server.server_address[1]}"}), flush=True)
    server.serve_forever()
