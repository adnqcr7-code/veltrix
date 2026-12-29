#!/usr/bin/env python3
# agent-perf-probe.py — timings for the Assistant's fast paths, mock brain only.
# Measures (all against a local OpenAI-compatible SSE mock + stub veltrix-ipc):
#   cold_first_delta  spawn daemon + send immediately -> first delta
#   warm_first_delta  second turn on the same daemon -> first delta
#   prewarmed_first   spawn, {t:prewarm}, wait ready/prewarmed, send -> first delta
#   parallel_tools    one step asking for 2 read tools (stub ipc sleeps 300ms each)
#   rotate_503        kilo lane: first free model 503s, second answers
#   stall_rotate      kilo lane: first model sends nothing for 6s (stall watchdog
#                     shortened via VELTRIX_AGENT_STALL_MS=800 for the probe)
#   cached_state      dump_state asked in two steps; stub ipc invocations counted
# Network variance is excluded by construction (loopback mock); real-provider
# first-token time is dominated by the provider and is NOT claimed here.
# Run: python3 scripts/dev/agent-perf-probe.py
import json, os, shutil, subprocess, sys, tempfile, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
DAEMON = REPO / "bin" / "veltrix-agent"
SCHEMA_DIR = Path(tempfile.mkdtemp(prefix="veltrix-perf-schemas-"))
for xml in (REPO / "config" / "gsettings").glob("*.gschema.xml"):
    shutil.copy(xml, SCHEMA_DIR)
subprocess.run(["glib-compile-schemas", "--strict", str(SCHEMA_DIR)], check=True)

def write_settings(home: Path, values: dict):
    kebab = lambda k: "".join("-" + c.lower() if c.isupper() else c for c in k)
    kf = home / "glib-2.0" / "settings" / "keyfile"
    kf.parent.mkdir(parents=True, exist_ok=True)
    kf.write_text("[org/veltrix/ai]\n" + "\n".join(f"{kebab(k)}={json.dumps(v)}" for k, v in values.items()) + "\n")

class Mock(BaseHTTPRequestHandler):
    mode = "plain"; hits = 0; models = []
    @classmethod
    def reset(cls, mode): cls.mode, cls.hits, cls.models = mode, 0, []
    def log_message(self, *a): pass
    @staticmethod
    def chunk(delta=None, finish=None):
        return "data: " + json.dumps({"id": "m", "choices": [{"index": 0, "delta": delta or {}, "finish_reason": finish}]}) + "\n\n"
    def fail(self, code):
        p = json.dumps({"error": {"message": "busy (probe)"}}).encode()
        self.send_response(code); self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(p))); self.end_headers(); self.wfile.write(p)
    def do_POST(self):
        Mock.hits += 1
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)) or 0)
        try: payload = json.loads(body)
        except Exception: payload = {}
        Mock.models.append(payload.get("model"))
        msgs = payload.get("messages", [])
        tool_results = sum(1 for m in msgs if m.get("role") == "tool")
        first_model = Mock.hits == 1
        if Mock.mode == "rotate503" and first_model:
            return self.fail(503)
        if Mock.mode == "stall" and first_model:
            time.sleep(6)  # send nothing: the watchdog should kill + rotate
        self.send_response(200); self.send_header("Content-Type", "text/event-stream"); self.end_headers()
        def send(s):
            try: self.wfile.write(s.encode()); self.wfile.flush()
            except Exception: pass
        def call(name, args, cid, idx=0):
            send(self.chunk(delta={"tool_calls": [{"index": idx, "id": cid, "type": "function",
                "function": {"name": name, "arguments": json.dumps(args)}}]}))
        if Mock.mode == "parallel" and tool_results == 0:
            call("get_config", {"key": "appearance.accent"}, "c1", 0)
            call("dump_state", {}, "c2", 1)
            send(self.chunk(finish="tool_calls"))
        elif Mock.mode == "cached" and tool_results < 2:
            call("dump_state", {}, f"c{tool_results}")
            send(self.chunk(finish="tool_calls"))
        else:
            send(self.chunk(delta={"content": "Hi."}))
            send(self.chunk(finish="stop"))
        send("data: [DONE]\n\n")

class Daemon:
    def __init__(self, port, provider="ollama", extra_env=None):
        self.tmp = Path(tempfile.mkdtemp(prefix="veltrix-perf-"))
        write_settings(self.tmp, {"brainBackend": "openai", "brainProvider": provider,
            "brainModel": "mock" if provider == "ollama" else "",
            "brainEndpoint": f"http://127.0.0.1:{port}/v1"})
        bind = self.tmp / "bin"; bind.mkdir()
        count = self.tmp / "ipc-count"
        (bind / "veltrix-ipc").write_text(
            "#!/bin/sh\n"
            f"echo \"$1\" >> {count}\n"
            "case \"$1\" in\n"
            " listActions) printf '%s' '{\"toggleCC\":{\"desc\":\"Toggle\"},\"listWindows\":{\"desc\":\"Windows\"}}' ;;\n"
            " getConfig) sleep 0.3; printf '%s' '{\"appearance.accent\":\"purple\"}' ;;\n"
            " dumpState) sleep 0.3; printf '%s' '{\"overlays\":{}}' ;;\n"
            " *) printf '%s' '{}' ;;\nesac\n")
        (bind / "veltrix-ipc").chmod(0o755)
        self.count_file = count
        env = dict(os.environ, XDG_CONFIG_HOME=str(self.tmp), XDG_STATE_HOME=str(self.tmp / "state"),
                   GSETTINGS_BACKEND="keyfile", GSETTINGS_SCHEMA_DIR=str(SCHEMA_DIR),
                   PATH=f"{bind}:{os.environ.get('PATH','')}", **(extra_env or {}))
        self.t_spawn = time.monotonic()
        self.proc = subprocess.Popen(["gjs", "-m", str(DAEMON)], stdin=subprocess.PIPE,
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env, text=True, bufsize=1)
        self.events = []  # (t, ev)
        self.cond = threading.Condition()
        threading.Thread(target=self._read, daemon=True).start()
    def _read(self):
        for line in self.proc.stdout:
            try: ev = json.loads(line)
            except Exception: continue
            with self.cond:
                self.events.append((time.monotonic(), ev)); self.cond.notify_all()
    def send(self, obj):
        self.proc.stdin.write(json.dumps(obj) + "\n"); self.proc.stdin.flush()
        return time.monotonic()
    def wait_for(self, pred, timeout=20):
        end = time.monotonic() + timeout
        with self.cond:
            while True:
                for t, ev in self.events:
                    if pred(ev): return t, ev
                if time.monotonic() > end: raise TimeoutError([e for _, e in self.events])
                self.cond.wait(0.05)
    def turn(self, text="hi"):
        with self.cond: self.events.clear()
        t0 = self.send({"t": "user", "text": text})
        t_think, _ = self.wait_for(lambda e: e.get("t") == "state" and e.get("s") == "thinking")
        t_delta, _ = self.wait_for(lambda e: e.get("t") == "delta")
        self.wait_for(lambda e: e.get("t") in ("done", "error"))
        return {"thinking_ms": round((t_think - t0) * 1000), "first_delta_ms": round((t_delta - t0) * 1000)}
    def ipc_calls(self):
        return self.count_file.read_text().split() if self.count_file.exists() else []
    def close(self):
        try: self.proc.stdin.close(); self.proc.wait(timeout=3)
        except Exception: self.proc.kill()
        shutil.rmtree(self.tmp, ignore_errors=True)

def main():
    srv = ThreadingHTTPServer(("127.0.0.1", 0), Mock)
    port = srv.server_address[1]
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    out = {}
    # cold + warm on one daemon
    Mock.reset("plain"); d = Daemon(port)
    out["cold"] = d.turn(); out["warm"] = d.turn(); d.close()
    # prewarmed
    Mock.reset("plain"); d = Daemon(port)
    d.send({"t": "prewarm"})
    try:
        d.wait_for(lambda e: e.get("t") in ("ready", "prewarmed"), timeout=5)
        out["prewarmed"] = d.turn()
    except TimeoutError:
        out["prewarmed"] = "no ready/prewarmed event (prewarm unsupported)"
    d.close()
    # parallel read tools (2 x 300ms stub): sequential ~=600ms tool time
    Mock.reset("parallel"); d = Daemon(port)
    t0 = time.monotonic(); d.turn(); out["parallel_tools_turn_ms"] = round((time.monotonic() - t0) * 1000); d.close()
    # kilo rotation on 503 (no same-model retry storm before rotating)
    Mock.reset("rotate503"); d = Daemon(port, provider="kilo")
    out["rotate503"] = d.turn(); out["rotate503_models"] = Mock.models; d.close()
    # stall watchdog rotation
    Mock.reset("stall"); d = Daemon(port, provider="kilo", extra_env={"VELTRIX_AGENT_STALL_MS": "800"})
    try:
        out["stall_rotate"] = d.turn(); out["stall_models"] = Mock.models
    except TimeoutError:
        out["stall_rotate"] = "timed out >20s (no watchdog)"
    d.close()
    # cached dump_state across steps
    Mock.reset("cached"); d = Daemon(port); d.turn()
    out["cached_dumpstate_ipc_calls"] = d.ipc_calls().count("dumpState"); d.close()
    print(json.dumps(out, indent=1))
    # Regression assertions (timings themselves are load-dependent; the
    # MECHANISMS are not): rotation must change model, the stall watchdog
    # must rotate, and the second dump_state must be served from cache.
    problems = []
    if len(set(out.get("rotate503_models", []))) < 2: problems.append("503 did not rotate model")
    if len(set(out.get("stall_models", []))) < 2: problems.append("stall did not rotate model")
    if out.get("cached_dumpstate_ipc_calls") != 1: problems.append("dump_state not cached")
    if isinstance(out.get("prewarmed"), str): problems.append("prewarm unsupported")
    for prob in problems: print(f"FAIL: {prob}", file=sys.stderr)
    return 1 if problems else 0

if __name__ == "__main__":
    sys.exit(main())
