#!/usr/bin/env python3
# agent-switch-test.py — the Local/Cloud switch contract.
#
# Proves, hermetically (mock cloud + mock Ollama, no real provider):
#   1. Pure mode logic (core/AgentProviders.ts): badge text for Cloud/Local/
#      Off, Kilo free-pool honesty before a turn, actual-model badge after
#      a rotation, privacy lines, mode-switch target (Cloud restores the
#      last cloud provider, never resets to Kilo), Ollama list parsing in
#      both shapes, install/pull help commands.
#   2. Daemon, ONE process, mid-conversation switch: turn 1 on mock Kilo
#      (first free pool 429s → rotation; {t:"brain"} must name the model
#      that ANSWERED), settings flipped to mock Ollama, turn 2 must carry
#      turn 1's full context to the local model and report
#      {t:"brain", provider:"ollama"}; flipped back to Kilo, turn 3 must
#      still carry the local turn. Context survives both switches.
#   3. Persist defaults: schema defaults are Cloud Kilo + last-cloud Kilo,
#      so a fresh install starts Cloud and the choice is GSettings state.
#
# Run: python3 scripts/ci/agent-switch-test.py
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
DAEMON = REPO / "bin" / "veltrix-agent"
failures = []


def check(name, problems):
    if problems:
        failures.append(name)
        print(f"FAIL {name}: " + "; ".join(problems))
    else:
        print(f"ok   {name}")


# ── 1. Pure logic, transpiled with esbuild (the repo's bundler) ─────────────
def pure_logic():
    src = REPO / "ui/shell/core/AgentProviders.ts"
    probe = """
import { brainMode, brainBadge, modePrivacyLine, modeSwitchTarget,
         parseOllamaModels, OLLAMA_INSTALL_CMD, OLLAMA_PULL_CMD } from %s
const eq = (a, b, what) => { if (a !== b) throw new Error(`${what}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`) }
eq(brainMode("kilo"), "cloud", "kilo mode")
eq(brainMode("ollama"), "local", "ollama mode")
eq(brainMode("anthropic"), "cloud", "anthropic mode")
eq(brainMode("custom", "http://localhost:8080/v1"), "local", "custom loopback mode")
eq(brainMode("custom", "https://api.example.com/v1"), "cloud", "custom remote mode")
eq(brainMode(""), "off", "off mode")
eq(brainBadge("kilo", ""), "Cloud · Kilo · free pool (rotates)", "kilo badge pre-turn")
eq(brainBadge("kilo", "", "upstage/solar-mini-4-5-free"),
   "Cloud · Kilo · upstage/solar-mini-4-5-free", "kilo badge after rotation")
eq(brainBadge("ollama", "llama3.2:3b"), "Local · Ollama · llama3.2:3b", "ollama badge")
eq(brainBadge("ollama", ""), "Local · Ollama · automatic (first installed)", "ollama auto badge")
eq(brainBadge("anthropic", "claude-x"), "Cloud · Anthropic · claude-x", "anthropic badge")
eq(brainBadge("", ""), "Off · no AI running", "off badge")
eq(modePrivacyLine("ollama"), "Local — nothing leaves this machine.", "local privacy")
if (!modePrivacyLine("kilo").includes("prompts go to Kilo")) throw new Error("cloud privacy")
eq(modeSwitchTarget("local", "anthropic"), "ollama", "to local")
eq(modeSwitchTarget("cloud", "anthropic"), "anthropic", "cloud restores last provider")
eq(modeSwitchTarget("cloud", ""), "kilo", "cloud default kilo")
eq(modeSwitchTarget("cloud", "ollama"), "kilo", "cloud never restores local")
eq(JSON.stringify(parseOllamaModels('{"models":[{"name":"llama3.2:3b"},{"name":"nomic-embed-text"}]}')),
   '["llama3.2:3b"]', "parse /api/tags")
eq(JSON.stringify(parseOllamaModels('{"data":[{"id":"qwen3:4b"}]}')), '["qwen3:4b"]', "parse /v1/models")
eq(JSON.stringify(parseOllamaModels('not json')), '[]', "parse garbage")
if (!OLLAMA_INSTALL_CMD.includes("pacman -S ollama")) throw new Error("install cmd")
if (!OLLAMA_PULL_CMD.includes("ollama pull")) throw new Error("pull cmd")
console.log("pure ok")
""" % json.dumps(str(src))
    # Node >= 22.6 strips erasable TS types natively; AgentProviders.ts is
    # pure (no gi:// imports) precisely so this probe can import it as-is.
    with tempfile.TemporaryDirectory() as td:
        entry = Path(td) / "probe.mts"
        entry.write_text(probe)
        r = subprocess.run(["node", str(entry)], capture_output=True, text=True)
        return [] if "pure ok" in r.stdout else [r.stderr.strip()[:300] or r.stdout[:300]]


# ── 2. Daemon mid-conversation switch ────────────────────────────────────────
class Stub(BaseHTTPRequestHandler):
    """One stub class, two instances: cloud (rotate once) + ollama."""
    seen = {}          # port -> {models:[], messages:[]}
    rotate_ports = set()

    def log_message(self, *a):
        pass

    def _json(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.endswith("/models"):
            self._json(200, {"data": [{"id": "llama3.2:3b"}, {"id": "qwen3:4b"}]})
        else:
            self._json(404, {"error": {"message": "not found"}})

    def do_POST(self):
        port = self.server.server_address[1]
        rec = Stub.seen.setdefault(port, {"models": [], "messages": []})
        payload = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
        model = payload.get("model", "")
        rec["models"].append(model)
        rec["messages"] = payload.get("messages", [])
        if port in Stub.rotate_ports and len(rec["models"]) == 1:
            self._json(429, {"error": {"message": "rate-limited upstream"}})
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        def chunk(delta=None, finish=None, usage=None):
            obj = {"id": "s1", "object": "chat.completion.chunk", "model": model}
            obj["usage"], obj["choices"] = (usage, []) if usage else \
                (None, [{"index": 0, "delta": delta or {}, "finish_reason": finish}])
            if usage is None:
                del obj["usage"]
            return "data: " + json.dumps(obj) + "\n\n"
        body = (chunk({"role": "assistant", "content": f"answer from {model}"})
                + chunk(finish="stop")
                + chunk(usage={"prompt_tokens": 10, "completion_tokens": 5})
                + "data: [DONE]\n\n")
        self.wfile.write(body.encode())


SCHEMA_DIR = Path(tempfile.mkdtemp(prefix="veltrix-switch-schemas-"))
for xml in (REPO / "config" / "gsettings").glob("*.gschema.xml"):
    shutil.copy(xml, SCHEMA_DIR)
subprocess.run(["glib-compile-schemas", "--strict", str(SCHEMA_DIR)], check=True)


def write_settings(config_home, values):
    kebab = lambda k: "".join("-" + c.lower() if c.isupper() else c for c in k)
    lines = ["[org/veltrix/ai]"] + [f"{kebab(k)}={json.dumps(v)}" for k, v in values.items()]
    keyfile = config_home / "glib-2.0" / "settings" / "keyfile"
    keyfile.parent.mkdir(parents=True, exist_ok=True)
    keyfile.write_text("\n".join(lines) + "\n")


def daemon_switch():
    cloud = ThreadingHTTPServer(("127.0.0.1", 0), Stub)
    ollama = ThreadingHTTPServer(("127.0.0.1", 0), Stub)
    for srv in (cloud, ollama):
        threading.Thread(target=srv.serve_forever, daemon=True).start()
    cport, oport = cloud.server_address[1], ollama.server_address[1]
    Stub.rotate_ports = {cport}
    tmp = Path(tempfile.mkdtemp(prefix="veltrix-switch-"))
    problems = []
    try:
        bind = tmp / "bin"; bind.mkdir()
        ipc = bind / "veltrix-ipc"
        ipc.write_text("#!/bin/sh\nprintf '{}'\n"); ipc.chmod(0o755)
        env = dict(os.environ, XDG_CONFIG_HOME=str(tmp), GSETTINGS_BACKEND="keyfile",
                   GSETTINGS_SCHEMA_DIR=str(SCHEMA_DIR), XDG_STATE_HOME=str(tmp / "state"),
                   PATH=f"{bind}:{os.environ.get('PATH', '')}", LANG="en_US.UTF-8",
                   DBUS_SESSION_BUS_ADDRESS="unix:path=/nonexistent-veltrix-test")
        kilo = {"brainProvider": "kilo", "brainBackend": "openai", "brainModel": "",
                "brainEndpoint": f"http://127.0.0.1:{cport}/v1", "brainLastCloudProvider": "kilo"}
        local = {"brainProvider": "ollama", "brainBackend": "openai", "brainModel": "llama3.2:3b",
                 "brainEndpoint": f"http://127.0.0.1:{oport}/v1", "brainLastCloudProvider": "kilo"}
        write_settings(tmp, kilo)
        proc = subprocess.Popen(["gjs", "-m", str(DAEMON)], stdin=subprocess.PIPE,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                env=env, text=True, bufsize=1)
        events, stderr = [], []
        idle = threading.Event()
        def read_out():
            for line in proc.stdout:
                try:
                    ev = json.loads(line)
                except Exception:
                    continue
                events.append(ev)
                if ev.get("t") == "state" and ev.get("s") == "idle":
                    idle.set()
        threading.Thread(target=read_out, daemon=True).start()
        threading.Thread(target=lambda: [stderr.append(l.rstrip()) for l in proc.stderr],
                         daemon=True).start()

        def turn(text):
            idle.clear()
            before = len(events)
            proc.stdin.write(json.dumps({"t": "user", "text": text}) + "\n")
            proc.stdin.flush()
            if not idle.wait(60):
                problems.append(f"turn {text!r} never went idle")
            return events[before:]

        # Turn 1: Cloud Kilo, first pool 429 → brain event names the answerer.
        ev1 = turn("remember the word BANANA")
        brain1 = [e for e in ev1 if e.get("t") == "brain"]
        cloud_models = Stub.seen.get(cport, {}).get("models", [])
        if len(cloud_models) < 2:
            problems.append(f"expected rotation across free pools, saw {cloud_models}")
        elif not brain1 or brain1[-1].get("provider") != "kilo" \
                or brain1[-1].get("model") != cloud_models[-1]:
            problems.append(f"brain event {brain1} != actual serving model {cloud_models[-1]}")

        # Switch to Local mid-conversation (what the toggle persists).
        write_settings(tmp, local)
        ev2 = turn("what word did I say?")
        brain2 = [e for e in ev2 if e.get("t") == "brain"]
        if not brain2 or brain2[-1] != {"t": "brain", "provider": "ollama", "model": "llama3.2:3b"}:
            problems.append(f"local brain event wrong: {brain2}")
        local_msgs = json.dumps(Stub.seen.get(oport, {}).get("messages", []))
        if "BANANA" not in local_msgs or "answer from" not in local_msgs:
            problems.append("local turn did not receive full prior context")

        # Switch back to Cloud: the local turn must be in context too.
        write_settings(tmp, kilo)
        turn("and what did the local model say?")
        cloud_msgs = json.dumps(Stub.seen.get(cport, {}).get("messages", []))
        if "BANANA" not in cloud_msgs or "what word did I say" not in cloud_msgs:
            problems.append("cloud turn after switch-back lost context")
        try:
            proc.stdin.close(); proc.wait(timeout=5)
        except Exception:
            proc.kill()
        if problems:
            problems.append("stderr tail: " + " | ".join(stderr[-5:]))
        return problems
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def schema_defaults():
    env = dict(os.environ, GSETTINGS_SCHEMA_DIR=str(SCHEMA_DIR), GSETTINGS_BACKEND="memory")
    out = {}
    for key in ("brain-provider", "brain-last-cloud-provider"):
        r = subprocess.run(["gsettings", "get", "org.veltrix.ai", key],
                           capture_output=True, text=True, env=env)
        out[key] = r.stdout.strip()
    return [] if out == {"brain-provider": "'kilo'", "brain-last-cloud-provider": "'kilo'"} \
        else [f"defaults {out}"]


def main():
    if not shutil.which("gjs"):
        print("FAIL: gjs not installed", file=sys.stderr)
        return 1
    check("pure mode/badge/privacy/parse logic", pure_logic())
    check("daemon switch keeps context + reports actual brain", daemon_switch())
    check("persist defaults: Cloud Kilo", schema_defaults())
    print(f"\n{'FAILURES: ' + ', '.join(failures) if failures else 'all switch checks passed'}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
