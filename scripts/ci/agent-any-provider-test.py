#!/usr/bin/env python3
# agent-any-provider-test.py — "add a key from ANY provider and make it the
# main AI", effort control, and the STOP button, against MOCK endpoints.
#
# Hermetic: a loopback stub speaks each wire (OpenAI-compatible, Anthropic
# Messages, Gemini generateContent); dummy keys live in a throwaway
# gnome-keyring (the real libsecret path, never a real key, never a live
# API). Proves: per-provider auth header + endpoint shape, effort payload
# per wire (and NOT sent when the model doesn't support it), missing-key
# plain refusal with zero network, custom endpoint validation, STOP
# aborting a mid-stream answer (partial kept) and a mid-tool subprocess
# (killed, turn ends, next turn's history still valid), and that no key
# ever reaches the daemon's stderr.
#
# Run: python3 scripts/ci/agent-any-provider-test.py

import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
DAEMON = REPO / "bin" / "veltrix-agent"
DEADLINE_S = 30

SCHEMA_DIR = Path(tempfile.mkdtemp(prefix="veltrix-agent-schemas-"))
for xml in (REPO / "config" / "gsettings").glob("*.gschema.xml"):
    shutil.copy(xml, SCHEMA_DIR)
subprocess.run(["glib-compile-schemas", "--strict", str(SCHEMA_DIR)], check=True)


def write_ai_settings(config_home: Path, values: dict) -> None:
    kebab = lambda k: "".join("-" + c.lower() if c.isupper() else c for c in k)
    lines = ["[org/veltrix/ai]"]
    for k, v in values.items():
        lines.append(f"{kebab(k)}={json.dumps(v)}")
    keyfile = config_home / "glib-2.0" / "settings" / "keyfile"
    keyfile.parent.mkdir(parents=True, exist_ok=True)
    keyfile.write_text("\n".join(lines) + "\n")


class Stub(BaseHTTPRequestHandler):
    mode = "openai"   # openai|anthropic|gemini|slow|tool
    requests = []     # {path, headers(dict lower), body}

    @classmethod
    def reset(cls, mode):
        cls.mode, cls.requests = mode, []

    def log_message(self, *a):
        pass

    def _sse(self, body: str):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        self.wfile.write(body.encode())

    def do_POST(self):
        length = int(self.headers.get("Content-Length", 0))
        raw = self.rfile.read(length) or b"{}"
        body = json.loads(raw)
        Stub.requests.append({
            "path": self.path,
            "headers": {k.lower(): v for k, v in self.headers.items()},
            "body": body,
        })
        mode = Stub.mode
        if mode == "anthropic":
            ev = lambda t, o: f"event: {t}\ndata: {json.dumps(o)}\n\n"
            self._sse(
                ev("message_start", {"type": "message_start", "message": {"usage": {"input_tokens": 11}}})
                + ev("content_block_start", {"type": "content_block_start", "index": 0,
                                             "content_block": {"type": "text", "text": ""}})
                + ev("content_block_delta", {"type": "content_block_delta", "index": 0,
                                             "delta": {"type": "text_delta", "text": "Hello from Claude stub."}})
                + ev("message_delta", {"type": "message_delta",
                                       "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 6}})
                + ev("message_stop", {"type": "message_stop"}))
            return
        if mode == "gemini":
            chunk = {"candidates": [{"content": {"role": "model",
                                                 "parts": [{"text": "Hello from Gemini stub."}]},
                                     "finishReason": "STOP"}],
                     "usageMetadata": {"promptTokenCount": 9, "candidatesTokenCount": 5}}
            self._sse("data: " + json.dumps(chunk) + "\n\n")
            return
        # OpenAI-compatible shapes.
        model = body.get("model", "")
        def chunk(delta=None, finish=None, usage=None):
            obj = {"id": "s1", "object": "chat.completion.chunk", "model": model}
            if usage is not None:
                obj["usage"], obj["choices"] = usage, []
            else:
                obj["choices"] = [{"index": 0, "delta": delta or {}, "finish_reason": finish}]
            return "data: " + json.dumps(obj) + "\n\n"
        if mode == "slow":
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            try:
                self.wfile.write(chunk({"content": "Partial answer "}).encode())
                self.wfile.flush()
                for i in range(60):
                    time.sleep(0.5)
                    self.wfile.write(chunk({"content": f"more{i} "}).encode())
                    self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError):
                pass
            return
        if mode == "tool" and len(Stub.requests) == 1:
            tc = {"index": 0, "id": "call_1", "type": "function",
                  "function": {"name": "run_action",
                               "arguments": json.dumps({"action": "list_windows", "args": []})}}
            self._sse(chunk({"tool_calls": [tc]}) + chunk(finish="tool_calls")
                      + chunk(usage={"prompt_tokens": 10, "completion_tokens": 5}) + "data: [DONE]\n\n")
            return
        self._sse(chunk({"content": "Hello from the stub."}) + chunk(finish="stop")
                  + chunk(usage={"prompt_tokens": 10, "completion_tokens": 5}) + "data: [DONE]\n\n")


class Daemon:
    """One daemon process, interactive (STOP needs mid-turn messages)."""
    def __init__(self, settings, env_extra, ipc_script="#!/bin/sh\nprintf '{}'\n"):
        self.tmp = Path(tempfile.mkdtemp(prefix="veltrix-any-provider-"))
        write_ai_settings(self.tmp, settings)
        bind = self.tmp / "bin"
        bind.mkdir()
        ipc = bind / "veltrix-ipc"
        ipc.write_text(ipc_script)
        ipc.chmod(0o755)
        env = dict(os.environ)
        env.update({
            "XDG_CONFIG_HOME": str(self.tmp),
            "GSETTINGS_BACKEND": "keyfile",
            "GSETTINGS_SCHEMA_DIR": str(SCHEMA_DIR),
            "XDG_STATE_HOME": str(self.tmp / "state"),
            "PATH": f"{bind}:{env.get('PATH', '')}",
            "LANG": "en_US.UTF-8",
        })
        env.update(env_extra)
        self.proc = subprocess.Popen(
            ["gjs", "-m", str(DAEMON)], stdin=subprocess.PIPE,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env,
            text=True, bufsize=1)
        self.events, self.stderr = [], []
        threading.Thread(target=self._read_out, daemon=True).start()
        threading.Thread(target=self._read_err, daemon=True).start()

    def _read_out(self):
        for line in self.proc.stdout:
            line = line.strip()
            if line:
                try:
                    self.events.append(json.loads(line))
                except Exception:
                    pass

    def _read_err(self):
        for line in self.proc.stderr:
            self.stderr.append(line.rstrip())

    def send(self, obj):
        self.proc.stdin.write(json.dumps(obj) + "\n")
        self.proc.stdin.flush()

    def wait_idle(self, timeout=DEADLINE_S):
        t0 = time.time()
        seen = 0
        while time.time() - t0 < timeout:
            idle = [e for e in self.events if e.get("t") == "state" and e.get("s") == "idle"]
            if len(idle) > seen:
                return True
            time.sleep(0.05)
        return False

    def turn(self, text="say hello"):
        before = len([e for e in self.events if e.get("t") == "state" and e.get("s") == "idle"])
        self.send({"t": "user", "text": text})
        t0 = time.time()
        while time.time() - t0 < DEADLINE_S:
            idle = len([e for e in self.events if e.get("t") == "state" and e.get("s") == "idle"])
            if idle > before:
                time.sleep(0.2)
                return self.events
            time.sleep(0.05)
        return self.events

    def close(self):
        try:
            self.proc.stdin.close()
            self.proc.wait(timeout=5)
        except Exception:
            self.proc.kill()
        shutil.rmtree(self.tmp, ignore_errors=True)


def answer_of(events):
    return "".join(e.get("text", "") for e in events if e.get("t") == "delta")

def error_of(events):
    errs = [e.get("message", "") for e in events if e.get("t") == "error"]
    return errs[-1] if errs else ""


def start_keyring(home: Path):
    """Throwaway dbus + gnome-keyring with dummy keys per provider."""
    env = dict(os.environ, HOME=str(home), XDG_RUNTIME_DIR=str(home / "run"))
    (home / "run").mkdir(parents=True, exist_ok=True)
    os.chmod(home / "run", 0o700)
    dbus = subprocess.run(["dbus-daemon", "--session", "--fork", "--print-address=1",
                           "--print-pid=1"], capture_output=True, text=True, env=env, check=True)
    addr, pid = dbus.stdout.strip().splitlines()[:2]
    env["DBUS_SESSION_BUS_ADDRESS"] = addr
    kr = subprocess.run(["gnome-keyring-daemon", "--unlock", "--components=secrets"],
                        input="\n", capture_output=True, text=True, env=env)
    for line in kr.stdout.splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            env[k] = v
    store = home / "store-keys.js"
    store.write_text("""
import Secret from "gi://Secret"
const schema = Secret.Schema.new("org.veltrix.assistant",
    Secret.SchemaFlags.DONT_MATCH_NAME, { provider: Secret.SchemaAttributeType.STRING })
for (const p of ARGV)
    Secret.password_store_sync(schema, { provider: p }, Secret.COLLECTION_DEFAULT,
        `Veltrix Assistant API key (${p})`, `test-key-${p}`, null)
print("stored")
""")
    r = subprocess.run(["gjs", "-m", str(store),
                        "openai", "anthropic", "gemini", "openrouter", "groq", "custom"],
                       capture_output=True, text=True, env=env)
    assert "stored" in r.stdout, f"keyring store failed: {r.stdout} {r.stderr}"
    return {"DBUS_SESSION_BUS_ADDRESS": addr,
            **{k: env[k] for k in env if k.startswith("GNOME_KEYRING")}}, int(pid)


def main():
    if not shutil.which("gjs") or not shutil.which("gnome-keyring-daemon"):
        print("FAIL: gjs + gnome-keyring-daemon needed", file=sys.stderr)
        return 1
    srv = ThreadingHTTPServer(("127.0.0.1", 0), Stub)
    port = srv.server_address[1]
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    stub = f"http://127.0.0.1:{port}/v1"
    failures = []

    def check(name, problems, daemon=None):
        if problems:
            failures.append(name)
            print(f"FAIL: {name}")
            for p in problems:
                print(f"  - {p}")
            if daemon:
                print(f"  events: {daemon.events}")
                print("  stderr tail: " + " | ".join(daemon.stderr[-6:]))
        else:
            print(f"PASS: {name}")

    with tempfile.TemporaryDirectory(prefix="veltrix-keyring-") as home:
        key_env, dbus_pid = start_keyring(Path(home))
        try:
            # 1. OpenAI: Bearer key from keyring, reasoning_effort (max→high).
            Stub.reset("openai")
            d = Daemon({"brainProvider": "openai", "brainBackend": "openai",
                        "brainModel": "gpt-5", "brainEndpoint": stub,
                        "brainEfforts": {"openai/gpt-5": "max"}}, key_env)
            ev = d.turn()
            req = Stub.requests[-1] if Stub.requests else {}
            check("openai: keyring key + effort max→high", [
                *([] if "Hello from the stub." in answer_of(ev) else [f"answer {answer_of(ev)!r} err {error_of(ev)!r}"]),
                *([] if req.get("headers", {}).get("authorization") == "Bearer test-key-openai"
                  else [f"auth header: {req.get('headers', {}).get('authorization')!r}"]),
                *([] if req.get("body", {}).get("reasoning_effort") == "high"
                  else [f"reasoning_effort: {req.get('body', {}).get('reasoning_effort')!r}"]),
                *([] if req.get("path", "").endswith("/chat/completions") else [f"path {req.get('path')}"]),
                *([] if not any("test-key" in l for l in d.stderr) else ["KEY LEAKED TO STDERR"]),
            ], d)
            d.close()

            # 2. OpenAI non-reasoning model: effort NOT sent.
            Stub.reset("openai")
            d = Daemon({"brainProvider": "openai", "brainBackend": "openai",
                        "brainModel": "gpt-4o", "brainEndpoint": stub,
                        "brainEfforts": {"openai/gpt-4o": "high"}}, key_env)
            ev = d.turn()
            req = Stub.requests[-1] if Stub.requests else {}
            check("openai gpt-4o: no effort field sent", [
                *([] if "reasoning_effort" not in req.get("body", {})
                  else [f"sent anyway: {req['body'].get('reasoning_effort')}"]),
            ], d)
            d.close()

            # 3. Anthropic native: x-api-key + version, thinking budget.
            Stub.reset("anthropic")
            d = Daemon({"brainProvider": "anthropic", "brainBackend": "anthropic",
                        "brainModel": "claude-sonnet-4-5", "brainEndpoint": stub,
                        "brainEfforts": {"anthropic/claude-sonnet-4-5": "low"}}, key_env)
            ev = d.turn()
            req = Stub.requests[-1] if Stub.requests else {}
            check("anthropic: native wire + thinking budget", [
                *([] if "Hello from Claude stub." in answer_of(ev) else [f"answer {answer_of(ev)!r} err {error_of(ev)!r}"]),
                *([] if req.get("headers", {}).get("x-api-key") == "test-key-anthropic" else ["x-api-key wrong"]),
                *([] if req.get("headers", {}).get("anthropic-version") else ["no anthropic-version"]),
                *([] if req.get("path", "").endswith("/messages") else [f"path {req.get('path')}"]),
                *([] if req.get("body", {}).get("thinking") == {"type": "enabled", "budget_tokens": 2048}
                  else [f"thinking: {req.get('body', {}).get('thinking')}"]),
                *([] if req.get("body", {}).get("max_tokens", 0) > 2048 else ["max_tokens <= budget"]),
                *([] if not any("test-key" in l for l in d.stderr) else ["KEY LEAKED TO STDERR"]),
            ], d)
            d.close()

            # 4. Gemini native: x-goog-api-key, thinkingBudget, model in path.
            Stub.reset("gemini")
            d = Daemon({"brainProvider": "gemini", "brainBackend": "gemini",
                        "brainModel": "gemini-2.5-flash",
                        "brainEndpoint": f"http://127.0.0.1:{port}/v1beta",
                        "brainEfforts": {"gemini/gemini-2.5-flash": "medium"}}, key_env)
            ev = d.turn()
            req = Stub.requests[-1] if Stub.requests else {}
            check("gemini: native wire + thinking budget", [
                *([] if "Hello from Gemini stub." in answer_of(ev) else [f"answer {answer_of(ev)!r} err {error_of(ev)!r}"]),
                *([] if req.get("headers", {}).get("x-goog-api-key") == "test-key-gemini" else ["x-goog-api-key wrong"]),
                *([] if "gemini-2.5-flash:streamGenerateContent" in req.get("path", "") else [f"path {req.get('path')}"]),
                *([] if req.get("body", {}).get("generationConfig", {}).get("thinkingConfig", {}).get("thinkingBudget") == 8192
                  else [f"generationConfig: {req.get('body', {}).get('generationConfig')}"]),
            ], d)
            d.close()

            # 5. OpenRouter: reasoning.effort shape.
            Stub.reset("openai")
            d = Daemon({"brainProvider": "openrouter", "brainBackend": "openai",
                        "brainModel": "openai/gpt-5", "brainEndpoint": stub,
                        "brainEfforts": {"openrouter/openai/gpt-5": "high"}}, key_env)
            d.turn()
            req = Stub.requests[-1] if Stub.requests else {}
            check("openrouter: reasoning.effort", [
                *([] if req.get("body", {}).get("reasoning") == {"effort": "high"}
                  else [f"reasoning: {req.get('body', {}).get('reasoning')}"]),
                *([] if req.get("headers", {}).get("authorization") == "Bearer test-key-openrouter" else ["auth wrong"]),
            ], d)
            d.close()

            # 6. Groq reasoning model: reasoning_effort; plain model: none.
            Stub.reset("openai")
            d = Daemon({"brainProvider": "groq", "brainBackend": "openai",
                        "brainModel": "openai/gpt-oss-120b", "brainEndpoint": stub,
                        "brainEfforts": {"groq/openai/gpt-oss-120b": "low"}}, key_env)
            d.turn()
            req = Stub.requests[-1] if Stub.requests else {}
            check("groq gpt-oss: reasoning_effort low", [
                *([] if req.get("body", {}).get("reasoning_effort") == "low"
                  else [f"reasoning_effort: {req.get('body', {}).get('reasoning_effort')}"]),
            ], d)
            d.close()

            # 7. Custom: user's URL + key + model, effort sent.
            Stub.reset("openai")
            d = Daemon({"brainProvider": "custom", "brainBackend": "openai",
                        "brainModel": "my-model", "brainEndpoint": stub,
                        "brainCustomEndpoint": stub,
                        "brainEfforts": {"custom/my-model": "medium"}}, key_env)
            ev = d.turn()
            req = Stub.requests[-1] if Stub.requests else {}
            check("custom: base URL + key + model + effort", [
                *([] if "Hello from the stub." in answer_of(ev) else [f"err {error_of(ev)!r}"]),
                *([] if req.get("headers", {}).get("authorization") == "Bearer test-key-custom" else ["auth wrong"]),
                *([] if req.get("body", {}).get("reasoning_effort") == "medium" else ["effort missing"]),
            ], d)
            d.close()

            # 8. Custom plain-http remote URL refused before any network.
            Stub.reset("openai")
            d = Daemon({"brainProvider": "custom", "brainBackend": "openai",
                        "brainModel": "my-model", "brainEndpoint": "http://example.com/v1",
                        "brainCustomEndpoint": "http://example.com/v1"}, key_env)
            ev = d.turn()
            check("custom http remote: refused plainly", [
                *([] if "unencrypted" in error_of(ev) else [f"error {error_of(ev)!r}"]),
                *([] if not Stub.requests else ["network was touched"]),
            ], d)
            d.close()

            # 9. Missing key (no keyring at all): plain refusal, zero hits.
            Stub.reset("openai")
            d = Daemon({"brainProvider": "openai", "brainBackend": "openai",
                        "brainModel": "gpt-5", "brainEndpoint": stub},
                       {"DBUS_SESSION_BUS_ADDRESS": "unix:path=/nonexistent-veltrix-test"})
            ev = d.turn()
            check("missing key: plain refusal, no network", [
                *([] if "No OpenAI API key" in error_of(ev) else [f"error {error_of(ev)!r}"]),
                *([] if not Stub.requests else ["network was touched"]),
            ], d)
            d.close()

            # 10. STOP mid-stream: partial kept, stopped event, fast idle,
            #     next turn still works (history valid).
            Stub.reset("slow")
            d = Daemon({"brainProvider": "kilo", "brainBackend": "openai",
                        "brainModel": "some/model", "brainEndpoint": stub}, key_env)
            d.send({"t": "user", "text": "write a lot"})
            t0 = time.time()
            while "Partial" not in answer_of(d.events) and time.time() - t0 < 10:
                time.sleep(0.05)
            t_cancel = time.time()
            d.send({"t": "cancel"})
            idle = d.wait_idle(timeout=5)
            stop_ms = int((time.time() - t_cancel) * 1000)
            partial = answer_of(d.events)
            Stub.reset("openai")
            ev2 = d.turn("again")
            check(f"STOP mid-stream: partial kept, idle in {stop_ms}ms, next turn ok", [
                *([] if idle and stop_ms < 3000 else [f"idle={idle} after {stop_ms}ms"]),
                *([] if "Partial answer" in partial else [f"partial lost: {partial!r}"]),
                *([] if any(e.get("t") == "stopped" for e in d.events) else ["no stopped event"]),
                *([] if "Hello from the stub." in answer_of(ev2) else [f"next turn err {error_of(ev2)!r}"]),
            ], d)
            d.close()

            # 11. STOP mid-tool: veltrix-ipc sleeps 30s; cancel must kill it
            #     and end the turn in seconds, not 30. Next turn's request
            #     must carry a tool result for the killed call.
            Stub.reset("tool")
            d = Daemon({"brainProvider": "kilo", "brainBackend": "openai",
                        "brainModel": "some/model", "brainEndpoint": stub}, key_env,
                       ipc_script="#!/bin/sh\nif [ \"$1\" = listActions ]; then printf '{\"listWindows\":{\"desc\":\"List windows\"}}'; exit 0; fi\nsleep 30\nprintf '{}'\n")
            d.send({"t": "user", "text": "list windows"})
            t0 = time.time()
            while not any(e.get("t") == "tool" for e in d.events) and time.time() - t0 < 15:
                time.sleep(0.05)
            time.sleep(0.5)   # tool subprocess is now sleeping
            t_cancel = time.time()
            d.send({"t": "cancel"})
            idle = d.wait_idle(timeout=8)
            stop_ms = int((time.time() - t_cancel) * 1000)
            Stub.mode = "openai"
            ev2 = d.turn("again")
            last_msgs = json.dumps(Stub.requests[-1]["body"].get("messages", [])) if Stub.requests else ""
            check(f"STOP mid-tool: killed, idle in {stop_ms}ms, history valid", [
                *([] if idle and stop_ms < 5000 else [f"idle={idle} after {stop_ms}ms (tool sleeps 30s)"]),
                *([] if any(e.get("t") == "stopped" for e in d.events) else ["no stopped event"]),
                *([] if '"tool_call_id": "call_1"' in last_msgs else ["killed call has no paired tool result in next request"]),
                *([] if "Hello from the stub." in answer_of(ev2) else [f"next turn err {error_of(ev2)!r}"]),
            ], d)
            d.close()
        finally:
            try:
                os.kill(dbus_pid, 15)
            except Exception:
                pass

    print(f"\n{'ALL PASS' if not failures else 'FAILURES: ' + ', '.join(failures)}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
