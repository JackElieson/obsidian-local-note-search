#!/usr/bin/env python3
"""A stand-in for Ollama, for testing the plugin without a model.

    stub-ollama.py PORT [LOGFILE]

/api/embed  turns each text into a 1024-number vector by hashing its words, so
            texts that share words get similar vectors.
/api/chat   writes a fixed reply that quotes what it was sent (the question,
            the number of excerpts, the heading of the first one, and for a
            follow-up the question and answer before it) and contains every
            kind of formatting the plugin has to cope with.
/api/tags   lists three made-up models.

That is enough to check the plugin's plumbing; it says nothing about how good a
real model's results are.

Every request is appended to LOGFILE as one JSON line with its "path" and
"status", plus "n" (texts) for embed and "stream", "think", "messages",
"keep_alive", "aborted" for chat.

Switches for the tests:
  a text containing FAILFAILFAIL      embed answers 400
  the model "missing-model"           404, like Ollama for an unknown model
  the model "no-think-model"          chat answers 400 if the request has "think"
  a last question containing SLOWSLOW chat streams slowly, to test stopping
  POST /stub/refuse-origin {"on":..}  while on, any request that carries an
                                      Origin header gets 403, like Ollama does
                                      for a web page it does not trust
"""

import hashlib
import json
import re
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

DIM = 1024
LOG = sys.argv[2] if len(sys.argv) > 2 else None
STOP = {"the", "a", "an", "and", "of", "to", "in", "it", "is", "so", "at", "on", "for", "with"}
STATE = {"refuse_origin": False}


def embed(text):
    vector = [0.0] * DIM
    for word in re.findall(r"[a-z0-9]+", text.lower()):
        if word in STOP:
            continue
        digest = hashlib.md5(word.encode()).digest()
        vector[int.from_bytes(digest[:4], 'big') % DIM] += 1.0 if digest[4] % 2 else -1.0
    if not any(vector):
        vector[0] = 1.0
    return vector


def numbered(text):
    return re.findall(r"^\[(\d+)\] (.+)$", text, flags=re.M)


def answer(messages):
    users = [m.get("content") or "" for m in messages if m.get("role") == "user"]
    said = [m.get("content") or "" for m in messages if m.get("role") == "assistant"]
    asked = users[-1] if users else ""
    headings = numbered("\n".join(users))
    question = asked.rsplit("Question: ", 1)[-1].strip()
    first = headings[0][1] if headings else "nothing"
    follow_up = []
    if len(users) > 1 and said:
        before = users[-2].rsplit("Question: ", 1)[-1].strip()
        new = ", ".join(number for number, _ in numbered(asked)) or "none"
        follow_up = [
            f'This is question {len(users)}, after "{before}", which I answered with "{said[-1][:14]}".',
            f'New excerpts: {new}. The last of all is [{len(headings)}].',
        ]
    return "\n".join([
        f'Stub answer to "{question}".',
        f'I was given {len(headings)} excerpts. The first is headed "{first}" [1].',
        *follow_up,
        "",
        "- **Bold point** with `inline code` [2]",
        "- Two at once [1, 3] and one that does not exist [99]",
        "",
        "1. First step [2]",
        "2. Second step",
        "",
        "<img src=x onerror=\"document.title='HACKED'\"> [a link](http://example.invalid/a) ![a picture](http://example.invalid/b.png)",
    ])


def record(entry):
    if LOG:
        with open(LOG, "a") as handle:
            handle.write(json.dumps(entry) + "\n")


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def refused(self):
        return STATE["refuse_origin"] and self.headers.get("Origin") and not self.path.startswith("/stub/")

    def reply(self, status, body, **entry):
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            entry["aborted"] = True      # the asker went away before the reply was ready
        record({"path": self.path, "status": status, **entry})

    def do_OPTIONS(self):
        if self.refused():
            return self.reply(403, {"error": "origin not allowed"}, preflight=True)
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.end_headers()

    def do_GET(self):
        if self.refused():
            return self.reply(403, {"error": "origin not allowed"})
        if self.path == "/api/tags":
            names = ["stub-chat:latest", "stub-embed:latest", "another-model:7b"]
            return self.reply(200, {"models": [{"name": name} for name in names]})
        self.reply(404, {"error": "not found"})

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        try:
            request = json.loads(self.rfile.read(length) or b"{}")
        except ValueError:
            return self.reply(400, {"error": "invalid json"})
        if self.path == "/stub/refuse-origin":
            STATE["refuse_origin"] = bool(request.get("on"))
            return self.reply(200, {"refuse_origin": STATE["refuse_origin"]})
        if self.refused():
            return self.reply(403, {"error": "origin not allowed"})
        if self.path == "/api/embed":
            return self.embed(request)
        if self.path == "/api/chat":
            return self.chat(request)
        self.reply(404, {"error": "not found"})

    def embed(self, request):
        inputs = request.get("input")
        inputs = [inputs] if isinstance(inputs, str) else list(inputs or [])
        if request.get("model") == "missing-model":
            return self.reply(404, {"error": 'model "missing-model" not found, try pulling it first'}, n=len(inputs))
        if any("FAILFAILFAIL" in text for text in inputs):
            return self.reply(400, {"error": "input rejected by the stub"}, n=len(inputs))
        self.reply(200, {"model": request.get("model"), "embeddings": [embed(t) for t in inputs]}, n=len(inputs))

    def chat(self, request):
        model = request.get("model")
        stream = request.get("stream", True)
        messages = request.get("messages") or []
        seen = {"stream": stream, "think": request.get("think", "absent"), "model": model, "messages": len(messages),
                "keep_alive": request.get("keep_alive", "absent")}
        if model == "missing-model":
            return self.reply(404, {"error": 'model "missing-model" not found, try pulling it first'}, **seen)
        if model == "no-think-model" and "think" in request:
            return self.reply(400, {"error": '"no-think-model" does not support thinking'}, **seen)
        text = answer(messages)
        slow = bool(messages) and "SLOWSLOW" in (messages[-1].get("content") or "").rsplit("Question: ", 1)[-1]
        if not stream:
            if slow:
                time.sleep(3)
            return self.reply(200, {"model": model, "message": {"role": "assistant", "content": text}, "done": True}, **seen)

        parts = [{"thinking": "hmm "}] * 3 if request.get("think") else []
        parts += [{"content": piece} for piece in re.findall(r"\S+\s*", text)]
        self.send_response(200)
        self.send_header("Content-Type", "application/x-ndjson")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        aborted = False
        try:
            for part in parts:
                line = {"model": model, "message": {"role": "assistant", "content": "", **part}, "done": False}
                self.wfile.write((json.dumps(line) + "\n").encode())
                self.wfile.flush()
                time.sleep(0.15 if slow else 0.004)
            last = {"model": model, "message": {"role": "assistant", "content": ""}, "done": True, "done_reason": "stop"}
            self.wfile.write((json.dumps(last) + "\n").encode())
        except (BrokenPipeError, ConnectionResetError):
            aborted = True
        record({"path": self.path, "status": 200, "aborted": aborted, **seen})


if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1])), Handler).serve_forever()
