"""Prueba CopyAgent.mq5 sin MT5: lo compila como C++ con un bróker simulado y lo
conecta al coordinador real. Necesita Visual Studio y `cargo build` hecho antes.

Uso: python ea/pruebas/probar.py <coordinator.exe> <carpeta temporal> [prueba...]
"""
import json, os, re, socket, sqlite3, subprocess, sys, threading, time, traceback
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HERE = Path(__file__).resolve().parent
COORDINATOR, TEMP = Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve()
MASTER, A, B = 1001, 2001, 2002
LONG = "9223372036854775807"


def translate(text):
    """De MQL5 a C++: arrays dinámicos, parámetros modificables y declaraciones previas."""
    text = re.sub(r"^#(property|include).*$", "", text, flags=re.M)
    text = re.sub(r"^(input|const) (\w+\s+\w+\s*=)", r"\2", text, flags=re.M)
    text = re.sub(r"(\w+)\s*&(\w+)\[\]", r"Array<\1>& \2", text)
    text = re.sub(r"^(\s*)(\w+)\s+(\w+)\[\];", r"\1Array<\2> \3;", text, flags=re.M)
    text = text.replace('? "" : ",")', '? string("") : string(","))')  # C++ no suma dos literales
    heads = re.findall(r"^((?:int|void|bool|string|ulong|ENUM_\w+) \w+\([^)]*\))\s*\n?\s*\{", text, flags=re.M)
    return text, "".join(h + ";\n" for h in heads)


def build():
    json_code, json_heads = translate((HERE.parent / "Json.mqh").read_text("utf-8"))
    agent, heads = translate((HERE.parent / "CopyAgent.mq5").read_text("utf-8"))
    first = agent.index("int OnInit()")
    source = '#include "mt5.h"\n' + json_code + agent[:first] + heads + agent[first:] + '\n#include "main.h"\n'
    TEMP.mkdir(parents=True, exist_ok=True)
    (TEMP / "agent.cpp").write_text(source, "utf-8")
    roots = Path(r"C:\Program Files\Microsoft Visual Studio").glob(r"*\*\VC\Auxiliary\Build\vcvars64.bat")
    script = TEMP / "build.bat"
    script.write_text(f'@call "{next(roots)}" >nul\n@cl /nologo /utf-8 /std:c++17 /EHsc /O1 /D_CRT_SECURE_NO_WARNINGS '
                      f'/I"{HERE}" agent.cpp /Fe:agent.exe /link winmm.lib\n')
    done = subprocess.run(["cmd", "/c", str(script)], cwd=TEMP, capture_output=True, text=True, errors="replace")
    if done.returncode:
        sys.exit(done.stdout + done.stderr)


def eventually(what, condition, seconds=8):
    limit = time.time() + seconds
    while not condition():
        assert time.time() < limit, "no ocurrió: " + what
        time.sleep(0.05)


class Terminal:
    def __init__(self, office, account, key="k", trade=True, result_ms=60000, **changes):
        role = "master" if account == MASTER else "slave"
        self.log = open(office.dir / f"ea-{account}.log", "ab")
        self.process = subprocess.Popen(
            [TEMP / "agent.exe", role, str(account), key, str(office.port), "01"[trade], str(result_ms)],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.log, text=True, encoding="utf-8", bufsize=1)
        for name, value in changes.items():
            self.set(name, value)

    def ask(self, line):
        self.process.stdin.write(line + "\n")
        return self.process.stdout.readline().strip()

    def set(self, name, value): self.ask(f"set {name} {value}")
    def open(self, volume=0.5, sl=3590, tp=3620): return int(self.ask(f"open {volume} {sl} {tp}"))
    def close(self, id, volume): assert self.ask(f"reduce {id} {volume}") == "1"
    @property
    def state(self): return json.loads(self.ask("status"))
    @property
    def positions(self): return self.state["positions"]
    @property
    def copy(self): return next((p for p in self.positions if p["ours"]), None)


class Office:
    def __init__(self, name, port, lots=None):
        self.dir, self.port, self.terminals = TEMP / name, port, []
        self.dir.mkdir(exist_ok=True)
        slaves = "".join(f'[[seguidora]]\ncuenta = {a}\nservidor = "Demo"\nlotaje = {(lots or {}).get(a, chr(123) + "modo=" + chr(34) + "mismo" + chr(34) + chr(125))}\n' for a in (A, B))
        (self.dir / "config.toml").write_text(
            f'puerto = {port}\nclave_local = "k"\ndivisa = "USD"\n[maestra]\ncuenta = {MASTER}\nservidor = "Demo"\n'
            f'{slaves}[simbolo.GOLD]\ndesviacion_maxima = 0.5\n', "utf-8")
        self.start()

    def start(self):
        self.log = open(self.dir / "coordinador.log", "ab")
        self.process = subprocess.Popen([COORDINATOR, self.dir / "config.toml"], stdin=subprocess.PIPE, stdout=self.log,
                                        stderr=self.log, env=dict(os.environ, LOCALAPPDATA=str(self.dir)))

    def kill(self):
        self.process.kill()
        self.process.wait()

    def terminal(self, account, **options):
        self.terminals.append(Terminal(self, account, **options))
        return self.terminals[-1]

    def staffed(self, **options):
        terminals = [self.terminal(MASTER), self.terminal(A, **options), self.terminal(B, **options)]
        self.settle(*terminals)
        return terminals

    def settle(self, *terminals):
        eventually("se estabilizan", lambda: all(t.state["settled"] for t in terminals), 15)
        time.sleep(0.2)

    def query(self, sql):
        db = sqlite3.connect(next(self.dir.glob("copiador-mt5/*.sqlite")))
        try: return db.execute(sql).fetchall()
        finally: db.close()

    def states(self): return [s for s, in self.query("SELECT state FROM trade ORDER BY position")]
    def logged(self, text): return text in (self.dir / "coordinador.log").read_text("utf-8", "replace")

    def shut(self):
        for t in self.terminals: t.process.kill()
        self.kill()


def ciclos(office):
    m, a, b = office.staffed()
    for n in range(1, 5):
        id = m.open()
        eventually("se copia", lambda: a.copy or b.copy)
        slave = a if a.copy else b
        assert (slave.copy["volume"], slave.copy["sl"], slave.copy["tp"]) == (0.5, 3590, 3620)
        m.ask(f"sltp {id} 3595 3620")
        eventually("copia el SL", lambda: slave.copy["sl"] == 3595)
        assert slave.copy["tp"] == 3620
        m.ask(f"sltp {id} 3595 3630")
        eventually("copia el TP", lambda: (slave.copy["sl"], slave.copy["tp"]) == (3595, 3630))
        m.close(id, 0.3)
        eventually("copia el parcial", lambda: slave.copy["volume"] == 0.2)
        m.close(id, 0.2)
        eventually("se cierra", lambda: not slave.positions and office.states()[-1] == "Closed")
    assert (m.state["opens"], m.state["changes"], m.state["closes"]) == (0, 0, 0)
    assert a.state["opens"] == b.state["opens"] == 2
    times = office.query("SELECT received_at - detected_at, answered_at - received_at FROM timing")
    assert len(times) == 4 and all(0 <= r < 1000 and 100 < w < 1000 for r, w in times), times
    office.note = f"detección→recepción {sorted(r for r, _ in times)} ms"


def reparto_y_corte_de_seguidora(office):
    m, a, b = office.staffed()
    ids = [m.open() for _ in range(3)]
    eventually("dos copias y un descarte", lambda: sorted(office.states()) == ["Discarded", "Open", "Open"])
    assert len(a.positions) == len(b.positions) == 1
    a.set("online", 0)
    eventually("se avisa en la maestra", lambda: any("2001" in x for x in m.state["alerts"]))
    for id in ids: m.close(id, 0.5)
    eventually("la otra cierra", lambda: not b.positions)
    a.set("blank", 1); a.set("online", 1)  # MT5 vuelve con la lista aún vacía
    time.sleep(2)
    assert sorted(office.states()) == ["Closed", "Closing", "Discarded"]
    a.set("blank", 0)
    eventually("cierra al volver", lambda: not a.positions and "Closing" not in office.states(), 15)
    assert (a.state["opens"], a.state["closes"]) == (1, 1)


def corte_de_maestra(office):
    m, a, b = office.staffed()
    m.open()
    eventually("se copia", lambda: office.states() == ["Open"])
    m.set("online", 0)
    eventually("avisan las seguidoras", lambda: any("1001" in x for x in a.state["alerts"]) and b.state["alerts"])
    m.open()  # abierta durante el corte: llega tarde
    m.set("blank", 1); m.set("online", 1)
    time.sleep(3)
    m.set("blank", 0)
    office.settle(m)
    time.sleep(1)
    assert len(a.positions) + len(b.positions) == 1 and a.state["closes"] + b.state["closes"] == 0
    assert a.state["opens"] + b.state["opens"] == 1


def matar_coordinador(office):
    m, a, b = office.staffed(latency=700)
    id = m.open()
    eventually("la orden sale", lambda: a.state["pending"] or b.state["pending"])
    office.kill()
    eventually("alerta en las terminales", lambda: all(t.state["alerts"] for t in (m, a, b)))
    slave = a if a.copy else b
    m.close(id, 0.2)
    office.start()
    eventually("la reconoce", lambda: office.states() == ["Open"], 15)
    eventually("aplica el parcial pendiente", lambda: slave.copy["volume"] == 0.3)
    m.close(id, 0.3)
    eventually("se cierra", lambda: office.states() == ["Closed"] and not slave.positions)
    assert a.state["opens"] + b.state["opens"] == 1


def cerrada_durante_la_caida(office):
    m, a, b = office.staffed(latency=700)
    m.open()
    eventually("la orden sale", lambda: a.state["pending"] or b.state["pending"])
    office.kill()
    eventually("se abre sin coordinador", lambda: a.copy or b.copy)
    slave = a if a.copy else b
    slave.close(slave.copy["id"], 0.5)  # salta su SL: solo queda en el historial
    office.start()
    eventually("la encuentra por su magic", lambda: office.states() == ["Closed"], 15)
    assert a.state["opens"] + b.state["opens"] == 1


def respuestas_perdidas(office):
    m, a, b = office.staffed(lose=1, result_ms=3000)
    id = m.open()
    eventually("se copia", lambda: a.copy or b.copy)
    slave = a if a.copy else b
    m.close(id, 0.1)
    time.sleep(1)
    assert slave.state["closes"] == 0  # espera a saber qué pasó con la apertura
    eventually("parcial", lambda: slave.copy["volume"] == 0.4)
    m.close(id, 0.1)
    eventually("segundo parcial", lambda: slave.copy["volume"] == 0.3)
    time.sleep(4)
    assert (slave.state["opens"], slave.state["closes"], slave.state["pending"]) == (1, 2, 0)
    m.close(id, 0.3)
    eventually("se cierra", lambda: office.states() == ["Closed"])


def respuesta_colocada_y_reinicio_del_ea(office):
    m, a, b = office.staffed(placed=1, fill=0.6)
    id = m.open()
    eventually("se copia lo ejecutado", lambda: office.states() == ["Open"])
    slave = a if a.copy else b
    assert slave.copy["volume"] == 0.3
    eventually("el historial da el resultado", lambda: slave.state["pending"] == 0)
    assert slave.ask("restart") == m.ask("restart") == "0"
    eventually("reconecta", lambda: slave.state["ready"] and m.state["ready"])
    m.close(id, 0.25)
    eventually("parcial en proporción", lambda: slave.copy["volume"] == 0.15, 12)
    m.close(id, 0.25)
    eventually("se cierra", lambda: office.states() == ["Closed"])
    assert slave.state["opens"] == 1


def rechazos(office):
    m, a, b = office.staffed()
    b.open(1.0)  # manual: ocupa la cuenta y no se toca
    time.sleep(0.5)
    def refused(what, name, value, normal, opens):
        before, known = a.state["opens"], len(office.states())
        a.set(name, value)
        id = m.open()
        eventually(what, lambda: len(office.states()) > known and office.states()[-1] == "Rejected")
        assert a.state["opens"] == before + opens and not a.positions, what
        a.set(name, normal)
        m.close(id, 0.5)
        time.sleep(0.8)
    refused("precio alejado", "price", 3600.6, 3600, 0)
    assert office.logged("peor que el de la maestra")
    a.set("frozen", 1)  # la red cae sin que MT5 lo note
    time.sleep(6)
    refused("precio congelado", "frozen", 1, 0, 0)
    assert office.logged("no se actualiza")
    refused("rechazo de la terminal", "local", 1, 0, 0)
    refused("rechazo del bróker", "code", 10019, 0, 1)
    a.set("placed", 1)
    refused("colocada y luego rechazada", "code", 10006, 0, 1)
    a.set("algo", 0)
    time.sleep(0.7)
    m.open()
    eventually("sin permiso no está libre", lambda: office.states()[-1] == "Discarded")
    b_state = b.state
    assert b_state["opens"] + b_state["closes"] + b_state["changes"] == 0 and len(b_state["positions"]) == 1


def trading_apagado(office):
    m, a, b = office.staffed()
    id = int(m.ask("open 0.5 0 0"))
    eventually("se copia", lambda: a.copy or b.copy)
    slave = a if a.copy else b
    slave.set("algo", 0)
    m.ask(f"sltp {id} 3590 0")
    m.close(id, 0.2)
    eventually("se avisa", lambda: any("no permite operar" in x for x in m.state["alerts"]))
    time.sleep(6)
    assert slave.state["changes"] == 0
    slave.set("algo", 1)
    eventually("el SL y el parcial llegan", lambda: (slave.copy["sl"], slave.copy["volume"]) == (3590, 0.3))


def reinicio_con_orden_en_vuelo(office):
    m, a, b = office.staffed(lose=1)
    id = m.open()
    eventually("se copia", lambda: a.copy or b.copy)
    slave = a if a.copy else b
    slave.ask("restart")  # cambiar de gráfico: el resultado ya no llegará
    m.close(id, 0.2)
    eventually("el recorte no espera un minuto", lambda: slave.copy["volume"] == 0.3, 12)


def cuentas_no_admitidas(office):
    m = office.terminal(MASTER)
    clave = office.terminal(A, key="otra")
    eventually("clave", lambda: "clave" in clave.state["problem"])
    clave.process.kill()
    for name, word in (("real", "demo"), ("netting", "hedging")):
        t = office.terminal(A)
        t.set(name, 1)
        eventually(word, lambda: word in t.state["problem"])
        assert not t.state["ready"]
        t.process.kill()
        time.sleep(0.3)
    sin_permiso, b = office.terminal(A, trade=False), office.terminal(B)
    office.settle(m, sin_permiso, b)
    m.open(); m.open()
    eventually("solo copia la autorizada", lambda: sorted(office.states()) == ["Discarded", "Open"])
    assert sin_permiso.state["opens"] == 0 and b.state["opens"] == 1
    b.set("login", 7)  # alguien entra con otra cuenta
    eventually("se desconecta", lambda: not b.state["ready"] and "parámetros" in b.state["problem"])


def lotajes(office):
    m, a, b = office.staffed(balance=250)
    m.open(0.4); m.open(0.4)
    eventually("dos copias", lambda: a.copy and b.copy)
    assert (a.copy["volume"], b.copy["volume"]) == (0.2, 0.1)


def mensajes(office):
    t = office.terminal(MASTER)
    examples = (HERE.parent.parent / "protocol" / "to_terminal.jsonl").read_text("utf-8").splitlines()
    for line in examples:
        assert t.ask("parse " + line) == "1", line
    order = next(l for l in examples if '"open"' in l)
    assert (t.ask("text magic " + order), t.ask("text max_deviation " + order)) == (LONG, "0.3")
    assert t.ask(r'text a {"a":"x\"y\\z ñ","b":[]}') == 'x"y\\z ñ'
    for bad in ('{', '{}', '{"a":1', '{"a":1}}', '{"a":{"b":1}}', '{"a":"x}', '{"a":nada}', '{"a":[1,2}', '{"a" 1}', 'hola', '[1]', '{"a":}', '{"a":1,}'):
        assert t.ask("parse " + bad) == "0", bad


class FakeCoordinator:
    """Acepta una terminal y le envía lo que se quiera, también lo que el real nunca enviaría."""
    def __init__(self, port):
        self.server, self.messages, self.acks = socket.create_server(("127.0.0.1", port)), [], True
        threading.Thread(target=self.serve, daemon=True).start()

    def serve(self):
        while True:
            self.client, _ = self.server.accept()
            try:
                for line in self.client.makefile(encoding="utf-8"):
                    message = json.loads(line)
                    self.messages.append(message)
                    if message["type"] == "hello": self.send(type="welcome", version=1, symbols=["GOLD"])
                    if message["type"] == "snapshot" and self.acks: self.send(type="ack", seq=message["seq"])
            except OSError:
                pass

    def send(self, **message): self.client.sendall((json.dumps(message) + "\n").encode())
    def last(self, kind): return next(m for m in reversed(self.messages) if m["type"] == kind)

    def order(self, magic, command, request=1, **fields):
        if command == "open":
            now = self.last("snapshot")["taken_at"]
            fields = dict(symbol="GOLD", side="buy", volume=0.5, sl=3590.0, tp=0.0, reference=3600.2, max_deviation=0.5,
                          filling="ioc", expires_at=now + 2000) | fields
        self.send(type="order", magic=str(magic), request=request, command=command, **fields)

    def result(self, magic, request=1, seconds=3):
        found = lambda: [m for m in self.messages if m["type"] == "result" and (m["magic"], m["request"]) == (str(magic), request)]
        eventually(f"resultado de {magic}", found, seconds)
        return found()


def defensas(office):
    office.kill()
    fake = FakeCoordinator(office.port)
    a = office.terminal(A)
    eventually("conecta", lambda: any(m["type"] == "snapshot" for m in fake.messages))
    def refuses(magic, reason, command="open", **fields):
        before = a.state
        fake.order(magic, command, **fields)
        answer = fake.result(magic, fields.get("request", 1))[-1]
        assert not answer["sent"] and reason in answer["reason"], answer
        after = a.state
        assert all(before[k] == after[k] for k in ("opens", "changes", "closes")), reason

    refuses(1, "estabilizando")
    office.settle(a)
    refuses(2, "caducada", expires_at=5)
    refuses(3, "peor", reference=3599.0)
    refuses(4, "incompleta", side="otro")
    fake.order(LONG, "open")
    assert fake.last("result") and fake.result(LONG)[0]["retcode"] == 10009
    assert fake.last("received")["magic"] == LONG
    id = str(a.copy["id"])
    fake.order(LONG, "open")  # repetida: ni se envía ni se contesta
    time.sleep(0.5)
    assert a.state["opens"] == 1 and len(fake.result(LONG)) == 1
    refuses(5, "ya tiene posiciones")
    refuses(6, "no es de esta operación", "close", position=id)
    refuses(LONG, "no existe", "close", request=2, position="77")
    refuses(LONG, "ese volumen", "reduce", request=3, position=id, remaining=0.5)
    fake.order(LONG, "change", 4, position=id, tp=3650.0)
    fake.result(LONG, 4)
    assert (a.copy["sl"], a.copy["tp"]) == (3590, 3650)

    a.set("latency", 1000)
    fake.order(LONG, "reduce", 5, position=id, remaining=0.3)
    time.sleep(0.3)
    assert fake.last("snapshot")["in_flight"] == [LONG]
    refuses(LONG, "sin resultado", "reduce", request=6, position=id, remaining=0.1)
    fake.result(LONG, 5)
    a.set("latency", 100)
    assert a.copy["volume"] == 0.3
    fake.order(LONG, "close", 7, position=id)
    fake.result(LONG, 7)
    a.ask("restart")  # olvida lo enviado: queda el historial
    office.settle(a)
    refuses(LONG, "historial", request=8)

    fake.acks = False
    eventually("alerta y desconecta", lambda: any("no responde" in x for x in a.state["alerts"]))
    assert a.state["opens"] == 1


LOTS = {A: '{ modo = "multiplicador", factor = 0.5 }', B: '{ modo = "proporcional" }'}
TESTS = [ciclos, reparto_y_corte_de_seguidora, corte_de_maestra, matar_coordinador, cerrada_durante_la_caida, respuestas_perdidas,
         respuesta_colocada_y_reinicio_del_ea, rechazos, trading_apagado,
         reinicio_con_orden_en_vuelo, cuentas_no_admitidas, lotajes, mensajes, defensas]


def run(item):
    number, test = item
    office = Office(f"{test.__name__}-{int(time.time() * 1000)}", 7900 + number, LOTS if test is lotajes else None)
    try:
        test(office)
        return True, f"bien   {test.__name__} {getattr(office, 'note', '')}"
    except Exception:
        return False, f"FALLO  {test.__name__} ({office.dir})\n{traceback.format_exc()}"
    finally:
        office.shut()


if __name__ == "__main__":
    build()
    wanted = [(i, t) for i, t in enumerate(TESTS) if len(sys.argv) < 4 or t.__name__ in sys.argv[3:]]
    with ThreadPoolExecutor(6) as pool:
        results = list(pool.map(run, wanted))
    print("\n".join(text for _, text in results))
    sys.exit(not all(ok for ok, _ in results))
