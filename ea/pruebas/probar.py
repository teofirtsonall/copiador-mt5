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
WAITING = ("La maestra aún espera la respuesta del bróker a la petición anterior, y otro cambio podría deshacerla. "
           "No se ha enviado nada. Espera hasta un minuto para moverla. Cerrarla sí puedes.")
NO_MANAGE = "falta la autorización «Maestra: autorizo mover y cerrar desde el panel» en los parámetros del EA"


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
    def __init__(self, office, account, key="k", trade=True, manage=False, real_ok=False, result_ms=60000, **changes):
        role = "master" if account == MASTER else "slave"
        self.log = open(office.dir / f"ea-{account}.log", "ab")
        self.process = subprocess.Popen(
            [TEMP / "agent.exe", role, str(account), key, str(office.port), "01"[trade], str(result_ms), "01"[manage], "01"[real_ok]],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.log, text=True, encoding="utf-8", bufsize=1)
        for name, value in changes.items():
            self.set(name, value)

    def ask(self, line):
        self.process.stdin.write(line + "\n")
        return self.process.stdout.readline().strip()

    def set(self, name, value): self.ask(f"set {name} {value}")
    def open(self, volume=0.5, sl=3590, tp=3620, magic=0, sell=0): return int(self.ask(f"open {volume} {sl} {tp} {magic} {sell}"))
    def close(self, id, volume): assert self.ask(f"reduce {id} {volume}") == "1"
    def deal(self, id, volume, profit=0, commission=0, reason=0): assert self.ask(f"deal {id} {volume} {profit} {commission} {reason}") == "1"
    @property
    def state(self): return json.loads(self.ask("status"))
    @property
    def positions(self): return self.state["positions"]
    @property
    def copy(self): return next((p for p in self.positions if p["ours"]), None)


class Office:
    def __init__(self, name, port, lots=None, real=()):
        self.dir, self.port, self.terminals = TEMP / name, port, []
        self.dir.mkdir(exist_ok=True)
        slaves = "".join(f'[[seguidora]]\ncuenta = {a}\nreal = {str(a in real).lower()}\nservidor = "Demo"\nlotaje = {(lots or {}).get(a, chr(123) + "modo=" + chr(34) + "mismo" + chr(34) + chr(125))}\n' for a in (A, B))
        (self.dir / "config.toml").write_text(
            f'puerto = {port}\nclave_local = "k"\ndivisa = "USD"\n[maestra]\ncuenta = {MASTER}\nreal = {str(MASTER in real).lower()}\nservidor = "Demo"\n'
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

    def states(self): return [s for s, in self.query("SELECT state FROM trade ORDER BY position, slave")]
    def all(self, state, trades=1): return self.states() == [state] * 2 * trades  # una por seguidora
    def logged(self, text): return text in (self.dir / "coordinador.log").read_text("utf-8", "replace")

    def shut(self):
        for t in self.terminals: t.process.kill()
        self.kill()


def recorded(office, count):
    """El resultado de cada posición cerrada, con la hora del PC y no la del bróker."""
    eventually("se guardan los resultados", lambda: len(office.query("SELECT 1 FROM result")) == count, 15)
    assert office.query("SELECT DISTINCT offset_ms FROM clock") == [(7200000,)]
    ages = [time.time() * 1000 - t for t, in office.query("SELECT closed_at FROM result")]
    assert all(-1000 < age < 60000 for age in ages), ages


def ciclos(office):
    m, a, b = office.terminal(MASTER, manage=True), office.terminal(A), office.terminal(B)  # el permiso no afecta a la copia
    office.settle(m, a, b)
    def both(what, check): eventually(what, lambda: a.copy and b.copy and check(a.copy) and check(b.copy))
    for n in range(1, 5):
        id = m.open()
        both("se copia en las dos", lambda c: (c["volume"], c["sl"], c["tp"]) == (0.5, 3590, 3620))
        m.ask(f"sltp {id} 3595 3620")
        both("copia el SL", lambda c: (c["sl"], c["tp"]) == (3595, 3620))
        m.ask(f"sltp {id} 3595 3630")
        both("copia el TP", lambda c: (c["sl"], c["tp"]) == (3595, 3630))
        m.close(id, 0.3)
        both("copia el parcial", lambda c: c["volume"] == 0.2)
        m.close(id, 0.2)
        eventually("se cierra", lambda: not a.positions and not b.positions and office.all("Closed", n))
    assert (m.state["opens"], m.state["changes"], m.state["closes"]) == (0, 0, 0)
    assert a.state["opens"] == b.state["opens"] == 4
    times = office.query("SELECT received_at - detected_at, answered_at - received_at FROM timing")
    assert len(times) == 8 and all(0 <= r < 1000 and 100 < w < 1000 for r, w in times), times
    office.note = f"detección→recepción {sorted(r for r, _ in times)} ms"
    recorded(office, 12)


def corte_de_seguidora(office):
    m, a, b = office.staffed()
    first = m.open()
    eventually("se copia en las dos", lambda: office.all("Open"))
    second = m.open()
    eventually("la segunda se descarta", lambda: office.states() == ["Open"] * 2 + ["Discarded"] * 2)
    assert len(a.positions) == len(b.positions) == 1
    a.set("online", 0)
    eventually("se avisa en la maestra", lambda: any("2001 no responde" in x for x in m.state["alerts"]))
    for id in (first, second): m.close(id, 0.5)
    eventually("la otra cierra", lambda: not b.positions)
    a.set("blank", 1); a.set("online", 1)  # MT5 vuelve con la lista aún vacía
    time.sleep(2)
    assert office.states() == ["Closing", "Closed", "Discarded", "Discarded"]
    a.set("blank", 0)
    eventually("cierra al volver", lambda: not a.positions and "Closing" not in office.states(), 15)
    assert (a.state["opens"], a.state["closes"]) == (1, 1)


def corte_de_maestra(office):
    m, a, b = office.staffed()
    m.open()
    eventually("se copia", lambda: office.all("Open"))
    m.set("online", 0)
    eventually("avisan las seguidoras", lambda: any("1001" in x for x in a.state["alerts"]) and b.state["alerts"])
    m.open()  # abierta durante el corte: llega tarde
    m.set("blank", 1); m.set("online", 1)
    time.sleep(3)
    m.set("blank", 0)
    office.settle(m)
    time.sleep(1)
    for t in (a, b): assert (len(t.positions), t.state["opens"], t.state["closes"]) == (1, 1, 0)


def matar_coordinador(office):
    m, a, b = office.staffed(latency=700)
    id = m.open()
    eventually("las órdenes salen", lambda: a.state["pending"] and b.state["pending"])
    office.kill()
    eventually("alerta en las terminales", lambda: all(t.state["alerts"] for t in (m, a, b)))
    m.close(id, 0.2)
    office.start()
    eventually("las reconoce", lambda: office.all("Open"), 15)
    eventually("aplica el parcial pendiente", lambda: a.copy["volume"] == b.copy["volume"] == 0.3)
    m.close(id, 0.3)
    eventually("se cierran", lambda: office.all("Closed") and not a.positions and not b.positions)
    assert a.state["opens"] == b.state["opens"] == 1


def cerrada_durante_la_caida(office):
    m, a, b = office.staffed(latency=700)
    m.open()
    eventually("las órdenes salen", lambda: a.state["pending"] and b.state["pending"])
    office.kill()
    eventually("se abren sin coordinador", lambda: a.copy and b.copy)
    a.close(a.copy["id"], 0.5)  # salta su SL: solo queda en el historial
    office.start()
    eventually("la encuentra por su magic; la otra sigue", lambda: office.states() == ["Closed", "Open"], 15)
    assert a.state["opens"] == b.state["opens"] == 1 and b.copy
    recorded(office, 1)


def respuestas_perdidas(office):
    m, a, b = office.staffed(lose=1, result_ms=3000)
    id = m.open()
    eventually("se copia", lambda: a.copy and b.copy)
    slave = a
    m.close(id, 0.1)
    time.sleep(1)
    assert slave.state["closes"] == 0  # espera a saber qué pasó con la apertura
    eventually("parcial", lambda: slave.copy["volume"] == 0.4)
    m.close(id, 0.1)
    eventually("segundo parcial", lambda: slave.copy["volume"] == 0.3)
    time.sleep(4)
    assert (slave.state["opens"], slave.state["closes"], slave.state["pending"]) == (1, 2, 0)
    m.close(id, 0.3)
    eventually("se cierra", lambda: office.all("Closed"))


def respuesta_colocada_y_reinicio_del_ea(office):
    m, a, b = office.staffed(placed=1, fill=0.6)
    id = m.open()
    eventually("se copia lo ejecutado", lambda: office.all("Open"))
    slave = a
    assert slave.copy["volume"] == 0.3
    eventually("el historial da el resultado", lambda: slave.state["pending"] == 0)
    assert slave.ask("restart") == m.ask("restart") == "0"
    eventually("reconecta", lambda: slave.state["ready"] and m.state["ready"])
    m.close(id, 0.25)
    eventually("parcial en proporción", lambda: slave.copy["volume"] == 0.15, 12)
    m.close(id, 0.25)
    eventually("se cierra", lambda: office.all("Closed"))
    assert slave.state["opens"] == 1


def rechazos(office):
    m, a, b = office.staffed()
    b.open(1.0)  # manual: ocupa la cuenta y no se toca
    time.sleep(0.5)
    def refused(what, name, value, normal, opens):
        before, known = a.state["opens"], len(office.states())
        a.set(name, value)
        id = m.open()
        eventually(what, lambda: len(office.states()) > known and office.states()[-2:] == ["Rejected", "Discarded"])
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
    eventually("sin permiso no está libre", lambda: office.states()[-2:] == ["Discarded"] * 2)
    b_state = b.state
    assert b_state["opens"] + b_state["closes"] + b_state["changes"] == 0 and len(b_state["positions"]) == 1


def trading_apagado(office):
    m, a, b = office.staffed()
    id = int(m.ask("open 0.5 0 0"))
    eventually("se copia", lambda: a.copy and b.copy)
    slave = a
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
    eventually("se copia", lambda: a.copy and b.copy)
    slave = a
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
    m.open()
    eventually("solo copia la autorizada", lambda: office.states() == ["Discarded", "Open"])
    assert sin_permiso.state["opens"] == 0 and b.state["opens"] == 1
    b.set("login", 7)  # alguien entra con otra cuenta
    eventually("se desconecta", lambda: not b.state["ready"] and "parámetros" in b.state["problem"])


def cuentas_reales(office):
    """La maestra y A están marcadas en config.toml; B, no, aunque su EA lo autorice."""
    m, a, b = (office.terminal(n, real=1, real_ok=True) for n in (MASTER, A, B))
    for t in (m, a, b):
        t.ask("restart")  # como al cambiar de cuenta: vuelve a presentarse
    eventually("las dos marcadas conectan", lambda: m.state["ready"] and a.state["ready"], 12)
    eventually("la otra no", lambda: "real = true" in b.state["problem"])
    time.sleep(6)
    id = m.open()
    eventually("copia la marcada", lambda: a.copy)
    assert b.state["opens"] == 0 and not b.state["ready"]
    m.close(id, m.positions[0]["volume"])
    eventually("y se cierra", lambda: not a.positions)


def lotajes(office):
    m, a, b = office.staffed(balance=250)
    m.open(0.4)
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
                    if message["type"] == "hello": self.send(type="welcome", version=3, symbols=["GOLD"])
                    if message["type"] == "snapshot" and self.acks: self.send(type="ack", seq=message["seq"])
            except OSError:
                pass

    def send(self, **message): self.client.sendall((json.dumps(message) + "\n").encode())
    def all(self, kind): return [m for m in self.messages if m["type"] == kind]
    def last(self, kind): return self.all(kind)[-1]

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

    def ask(self, request, action, position, **fields):
        fields = dict(expires_at=self.last("snapshot")["taken_at"] + 5000) | fields
        self.send(type="manage", request=request, action=action, position=str(position), **{k: v for k, v in fields.items() if v is not None})

    def manage(self, request, action, position, seconds=3, **fields):
        self.ask(request, action, position, **fields)
        return self.managed(request, seconds)

    def managed(self, request, seconds=3):
        found = lambda: [m for m in self.all("managed") if m["request"] == request]
        eventually(f"respuesta a la petición {request}", found, seconds)
        answer, = found()
        assert set(answer) == {"type", "request", "sent", "retcode", "reason"}, answer
        return answer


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

    a.set("gone", 1)  # desaparece tras elegirla: un cierre sin ticket abriría otra
    refuses(LONG, "ya no existe", "close", request=9, position=id)
    a.set("gone", 0)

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


def ceros_en_las_copias(office):
    """Un SL o un TP que al redondearlo quedaría en cero no se envía: sería no tenerlo. Un cero de verdad, sí."""
    office.kill()
    fake = FakeCoordinator(office.port)
    a = office.terminal(A)
    eventually("conecta", lambda: any(m["type"] == "snapshot" for m in fake.messages))
    office.settle(a)
    cases = [(2, 0.004, False), (0, 0.4, False), (5, 0.004, True), (0, 3590.0, True), (2, 0.0, True)]
    for n, (digits, price, sent) in enumerate(cases):
        a.set("digits", digits)
        for field in ("sl", "tp"):
            magic, before = 100 + 2 * n + (field == "tp"), a.state
            fake.order(magic, "open", **{"sl": 0.0, "tp": 0.0, field: price})
            answer, = fake.result(magic)
            assert answer["sent"] == sent and (sent or "no es un precio posible" in answer["reason"]), (digits, field, answer)
            if not sent:
                assert a.state["opens"] == before["opens"] and not a.copy
                continue
            assert a.copy[field] == price, (digits, field, a.copy)
            id = str(a.copy["id"])
            for request, (value, moves) in enumerate([(0.4 if digits == 0 else 0.004, digits == 5), (0.0, True)], 2):
                changes = a.state["changes"]
                fake.order(magic, "change", request, position=id, **{field: value})
                answer, = fake.result(magic, request)
                assert answer["sent"] == moves and (moves or "no es un precio posible" in answer["reason"]), (digits, field, answer)
                assert a.state["changes"] == changes + moves and a.copy[field] == (value if moves else price)
            fake.order(magic, "close", 4, position=id)
            fake.result(magic, 4)
            eventually("se cierra", lambda: not a.positions)


def informa_para_el_panel(office):
    office.kill()
    fake = FakeCoordinator(office.port)
    a = office.terminal(A)
    office.settle(a)
    hello = fake.last("hello")
    assert hello["version"] == 3
    gold = fake.last("symbols")["symbols"][0]
    assert (gold["name"], gold["digits"], gold["tick_size"], gold["tick_value"]) == ("GOLD", 2, 0.01, 1)
    assert fake.last("snapshot")["trade_problem"] == ""

    before = len(fake.all("symbols"))
    fake.send(type="symbols", symbols=["GOLD", "EURUSD"])
    fake.order(5, "open")  # sin esperar: el precio de GOLD sigue siendo reciente
    result = fake.result(5)[0]
    assert result["retcode"] == 10009, result
    eventually("llegan los dos símbolos", lambda: [s["name"] for s in fake.last("symbols")["symbols"]] == ["GOLD", "EURUSD"])
    assert len(fake.all("symbols")) == before + 1 and fake.all("hello") == [hello]

    a.set("price", 3601); a.set("swap", -0.5)
    eventually("la foto lleva el resultado", lambda: fake.last("snapshot")["positions"][0]["current"] == 3601)
    eventually("con el swap", lambda: abs(fake.last("snapshot")["positions"][0]["profit"] - 39.5) < 1e-6)  # 0,80 × 0,5 × 100 − 0,50
    a.set("algo", 0)
    eventually("dice por qué no opera", lambda: "algorítmico" in fake.last("snapshot")["trade_problem"])
    assert not fake.last("snapshot")["trading_allowed"]
    a.process.kill()
    office.terminal(MASTER)
    eventually("la maestra también", lambda: fake.last("snapshot")["account"] == str(MASTER))
    assert fake.last("snapshot")["trade_problem"] == NO_MANAGE and not fake.last("snapshot")["trading_allowed"]


def cerradas(office):
    office.kill()
    fake = FakeCoordinator(office.port)
    m = office.terminal(MASTER)
    office.settle(m)
    def ask(since):
        fake.messages.clear()
        fake.send(type="closed_since", since=since)
    def answer(since):
        ask(since)
        eventually("termina", lambda: fake.all("closed") and fake.last("closed")["done"])
        return [p for x in fake.all("closed") for p in x["positions"]]
    def now():
        eventually("llega una foto", lambda: fake.all("snapshot"))
        return fake.last("snapshot")["server_time"]

    assert answer(0) == [] and len(fake.all("closed")) == 1  # el ingreso y la retirada no cuentan
    start, closed = now(), []
    for _ in range(60):
        closed.append(m.open())
        m.deal(closed[-1], 0.5)
    half = m.open()
    m.deal(half, 0.2)
    m.set("slow", 8)  # leerlas todas de una vez tardaría medio segundo
    ask(start)
    began, opened = time.time(), str(m.open())
    while not any(p["id"] == opened for x in fake.all("snapshot") for p in x["positions"]):
        assert time.time() - began < 0.2, "la foto esperó al historial"
        time.sleep(0.002)
    assert not any(x["done"] for x in fake.all("closed"))  # aún seguía leyendo
    eventually("termina", lambda: fake.all("closed") and fake.last("closed")["done"])
    parts = fake.all("closed")
    assert [(len(x["positions"]), x["done"]) for x in parts] == [(50, False), (10, True)]
    assert sorted(int(p["id"]) for x in parts for p in x["positions"]) == closed

    ask(start)
    time.sleep(0.05)
    fake.send(type="closed_since", since=start + 3600000)  # sustituye a la anterior
    time.sleep(1.5)
    assert [(x["positions"], x["done"]) for x in fake.all("closed")] == [([], True)]
    m.set("slow", 0)

    time.sleep(1.1)
    since = now()
    m.set("commission", -0.07)
    id = m.open()
    m.set("commission", 0)
    m.deal(id, 0.3, 10)
    m.set("price", 3605)
    time.sleep(0.05)
    m.deal(id, 0.2, 4.16, -0.07)
    p, = answer(since)
    assert (p["id"], p["magic"], p["symbol"], p["side"], p["volume"], p["closed_by"]) == (str(id), "0", "GOLD", "buy", 0.5, "user"), p
    assert abs(p["profit"] - 14.02) < 1e-6 and abs(p["price"] - 3600.2) < 1e-6 and abs(p["close_price"] - 3602) < 1e-6, p
    assert since <= p["opened_at"] < p["closed_at"] < since + 5000, p

    reasons = {0: "user", 1: "user", 2: "user", 3: "expert", 4: "sl", 5: "tp", 6: "stop_out", 7: "other"}
    expected = {}
    for reason, name in reasons.items():
        id = m.open()
        m.deal(id, 0.1, reason=(reason + 1) % 8)  # manda la última salida
        time.sleep(0.02)
        m.deal(id, 0.4, reason=reason)
        expected[str(id)] = name
    got = {p["id"]: p["closed_by"] for p in answer(since)}
    assert expected.items() <= got.items() and len(got) == 9, got

    m.set("swap", -0.5); m.set("fee", -0.1)
    m.deal(half, 0.3, 2)  # abierta antes de `since` y terminada después
    p = next(p for p in answer(since) if p["id"] == str(half))
    assert abs(p["profit"] - 1.4) < 1e-6, p  # 2 − 0,50 − 0,10
    # Un historial que no se puede leer se reintenta: no se da por vacío.
    m.set("history", 0)
    ask(since)
    before = m.state["reads"]
    time.sleep(1)
    assert not fake.all("closed") and m.state["ready"]
    assert 2 <= m.state["reads"] - before <= 5  # cada 250 ms, no en cada ciclo
    m.set("history", 1)
    eventually("contesta al poder leerlo", lambda: fake.all("closed") and fake.last("closed")["done"])
    assert len(fake.last("closed")["positions"]) == 10
    shape = lambda: [(len(x["positions"]), x["done"]) for x in fake.all("closed")]
    m.set("lost", half)  # falta su apertura: se espera, pero las demás, que van detrás, salen ya
    ask(since)
    eventually("salen las demás", lambda: shape() == [(9, False)], 1)
    m.set("lost", 0)
    eventually("contesta al completarse", lambda: shape() == [(9, False), (1, True)], 1)
    m.set("lost", half)
    began, done = time.time(), False
    while not done:  # aunque se repita la petición, no se espera para siempre
        assert time.time() - began < 14, "la espera empieza de nuevo con cada petición"
        ask(since)
        time.sleep(2)
        done = shape() != [(9, False)]
    assert time.time() - began > 10 and shape()[-1][1] and sum(n for n, _ in shape()) == 9, shape()
    assert len(answer(since)) == 9 and len(fake.all("closed")) == 1  # ya no se espera otra vez
    m.set("lost", 0)
    assert len(answer(since)) == 10
    m.set("lost", half)  # ya se leyó completa: si vuelve a faltar, se espera de nuevo
    ask(since)
    eventually("se espera otra vez", lambda: shape() == [(9, False)], 2)
    m.set("lost", 0)
    m.set("online", 0)
    time.sleep(0.8)
    m.set("blank", 1); m.set("online", 1)  # MT5 vuelve con el historial aún vacío
    ask(since)
    time.sleep(2)
    assert not fake.all("closed")
    m.set("blank", 0)
    eventually("contesta con todas", lambda: fake.all("closed") and fake.last("closed")["done"])
    assert len(fake.last("closed")["positions"]) == 10


def velas(office):
    office.kill()
    fake = FakeCoordinator(office.port)
    m = office.terminal(MASTER)
    eventually("conecta", lambda: fake.all("snapshot"))
    candles = lambda symbol="GOLD": [x for x in fake.all("candles") if x["symbol"] == symbol]
    def chart(*symbols):
        fake.messages.clear()
        fake.send(type="chart", symbols=symbols)
    time.sleep(1)
    assert not fake.all("candles")
    chart("GOLD")
    time.sleep(3)
    first, *rest = candles()
    assert first["reset"] and len(first["candles"]) == 120
    times = [c[0] for c in first["candles"]]
    assert all(b - a == 60000 for a, b in zip(times, times[1:])) and times[-1] % 60000 == 0
    assert all(low <= min(o, c) and max(o, c) <= high for _, o, high, low, c in first["candles"])
    assert 3 <= len(rest) <= 6 and all(not x["reset"] and len(x["candles"]) == 2 for x in rest), len(rest)
    assert rest[0]["candles"][-1][4] < rest[-1]["candles"][-1][4] or rest[0]["candles"][-1][0] < rest[-1]["candles"][-1][0]
    m.set("minutes", 5)  # vuelve la red: con dos velas quedaría un hueco
    eventually("se repiten todas", lambda: len([x for x in candles() if x["reset"]]) == 2)
    chart("GOLD", "EURUSD")
    eventually("llegan las dos", lambda: all(len(candles(s)) > 1 and candles(s)[0]["reset"] for s in ("GOLD", "EURUSD")))
    chart()
    time.sleep(0.2)
    fake.messages.clear()
    time.sleep(1.2)
    assert not fake.all("candles")
    m.set("bars", 40)  # MT5 aún las está descargando
    chart("GOLD")
    eventually("manda las que hay", lambda: candles() and candles()[0]["reset"] and len(candles()[0]["candles"]) == 40)
    eventually("y sigue al día", lambda: not candles()[-1]["reset"] and len(candles()[-1]["candles"]) == 2)
    m.set("bars", 100000)
    eventually("luego, las 120", lambda: any(x["reset"] and len(x["candles"]) == 120 for x in candles()))
    fake.messages.clear()
    fake.client.shutdown(socket.SHUT_RDWR)
    eventually("reconecta", lambda: fake.all("hello") and fake.all("snapshot"))
    time.sleep(1)
    assert not fake.all("candles") and m.state["handles"] == 0


def velas_sin_descargar(office):
    office.kill()
    fake = FakeCoordinator(office.port)
    m = office.terminal(MASTER, synced=0)
    eventually("conecta", lambda: fake.all("snapshot"))
    fake.send(type="chart", symbols=["GOLD"])
    time.sleep(1.5)
    began, opened = time.time(), str(m.open())
    while not any(p["id"] == opened for x in fake.all("snapshot") for p in x["positions"]):
        assert time.time() - began < 0.2, "la foto esperó a las velas"
        time.sleep(0.002)
    assert not fake.all("candles") and (m.state["copies"], m.state["handles"]) == (0, 1)
    m.set("synced", 1)
    eventually("llegan al sincronizarse", lambda: fake.all("candles"))
    assert fake.all("candles")[0]["reset"] and len(fake.all("candles")[0]["candles"]) == 120
    fake.send(type="chart", symbols=["GOLD", "EURUSD"])
    eventually("un indicador por símbolo", lambda: m.state["handles"] == 2)
    fake.send(type="chart", symbols=["EURUSD"])
    eventually("suelta el que sobra", lambda: m.state["handles"] == 1)
    fake.send(type="chart", symbols=[])
    eventually("y el último", lambda: m.state["handles"] == 0)
    m.set("bars", 0)  # sincronizado, pero con el indicador aún sin calcular
    before = m.state["copies"]
    fake.send(type="chart", symbols=["GOLD"])
    time.sleep(1)
    assert m.state["copies"] == before
    fake.send(type="chart", symbols=[])
    m.set("bars", 40)  # pocas y sin crecer: no se repite la petición entera
    fake.messages.clear()
    fake.send(type="chart", symbols=["GOLD"])
    time.sleep(6.5)
    assert [len(x["candles"]) for x in fake.all("candles") if x["reset"]] == [40]
    m.set("indicator", 0)  # MT5 no lo crea: se reintenta sin prisa
    fake.send(type="chart", symbols=["EURUSD"])
    before = m.state["tried"]
    time.sleep(1)
    assert m.state["tried"] - before <= 1 and m.state["handles"] == 0


def velas_lentas(office):
    office.kill()
    fake = FakeCoordinator(office.port)
    m = office.terminal(MASTER, copy_ms=300)
    eventually("conecta", lambda: fake.all("snapshot"))
    def copies(*symbols):
        before = m.state["copies"]
        fake.send(type="chart", symbols=symbols)
        time.sleep(2)
        return m.state["copies"] - before
    assert copies("GOLD") == 1
    assert copies("GOLD") == 0  # la misma lista no es un cambio
    m.set("copy_ms", 0)
    assert not fake.all("candles") and copies("GOLD", "EURUSD") > 2
    assert {x["symbol"] for x in fake.all("candles")} == {"GOLD", "EURUSD"}
    assert "Velas de GOLD" in (office.dir / f"ea-{MASTER}.log").read_text("utf-8", "replace")


def maestra_gestionada(office):
    office.kill()
    fake = FakeCoordinator(office.port)
    m = office.terminal(MASTER, manage=True)
    eventually("conecta", lambda: fake.all("snapshot"))
    sent = lambda t: [t.state[k] for k in ("opens", "changes", "closes")]
    levels = lambda id: next((p["sl"], p["tp"]) for p in m.positions if p["id"] == id)
    def refuses(t, answer, reason, before):
        assert not answer["sent"] and answer["retcode"] == 0 and reason in answer["reason"], answer
        assert sent(t) == before, reason
    time.sleep(0.3)
    assert fake.last("snapshot")["trade_problem"] == "" and fake.last("snapshot")["trading_allowed"]

    id, other = m.open(), m.open(sl=3700, tp=3500, magic=77, sell=1)
    answer = fake.manage(1, "change", id, sl=3640.0)
    assert answer["sent"] and answer["retcode"] == 10009 and levels(id) == (3640, 3620), answer
    fake.manage(2, "change", id, sl=0.0)
    assert levels(id) == (0, 3620)
    fake.manage(3, "change", id, tp=3655.0)
    assert levels(id) == (0, 3655) and levels(other) == (3700, 3500)
    refuses(m, fake.manage(4, "close", 77), "no existe", [0, 3, 0])
    refuses(m, fake.manage(5, "change", 0, sl=1.0), "no existe", [0, 3, 0])

    for n, (command, fields) in enumerate([("open", {}), ("close", {"position": str(other)}), ("reduce", {"position": str(other), "remaining": 0.1}),
                                           ("change", {"position": str(other), "sl": 1.0})]):
        fake.order(77, command, n + 1, **fields)  # órdenes de copia, con el magic de una posición suya
        refuses(m, fake.result(77, n + 1)[0] | {"retcode": 0}, "la maestra no copia", [0, 3, 0])

    for n, expires_at in ((20, 5), (21, 0), (22, None)):  # caducada, o sin decir cuándo
        reason = "no dice cuándo caduca" if expires_at is None else "caducada"
        refuses(m, fake.manage(n, "close", id, expires_at=expires_at), reason, [0, 3, 0])
        refuses(m, fake.manage(n + 10, "change", id, sl=1.0, expires_at=expires_at), reason, [0, 3, 0])

    m.set("gone", 1)  # la posición desaparece justo después de elegirla
    refuses(m, fake.manage(6, "close", id), "ya no existe", [0, 3, 0])
    refuses(m, fake.manage(7, "change", id, sl=1.0), "ya no existe", [0, 3, 0])
    m.set("gone", 0)
    m.set("algo", 0)
    refuses(m, fake.manage(8, "close", id), "algorítmico", [0, 3, 0])
    m.set("algo", 1)

    m.set("latency", 800)
    fake.ask(9, "close", other)
    time.sleep(0.5)
    assert m.state["pending"] == 1 and fake.last("snapshot")["in_flight"] == [] and not [x for x in fake.all("managed") if x["request"] == 9]
    assert fake.managed(9)["retcode"] == 10009 and [p["id"] for p in m.positions] == [id]
    fake.ask(10, "close", id)
    time.sleep(0.3)
    m.close(id, 0.5)  # la cierra el usuario con la petición ya en camino
    answer = fake.managed(10)
    assert answer["sent"] and answer["retcode"] == 10036 and not m.positions and sent(m) == [0, 3, 2], answer

    id = m.open()
    fake.ask(11, "close", id)
    time.sleep(0.3)
    fake.send(type="refused", reason="prueba")  # diez segundos sin conexión: la respuesta espera
    eventually("se cierra sin conexión", lambda: not m.positions and not m.state["pending"])
    assert not m.state["ready"] and not [x for x in fake.all("managed") if x["request"] == 11]
    assert fake.managed(11, 15)["retcode"] == 10009
    m.set("latency", 100)

    id = m.open()
    fake.acks = False
    hellos = len(fake.all("hello"))
    eventually("desconecta y vuelve", lambda: len(fake.all("hello")) > hellos and m.state["ready"], 10)
    refuses(m, fake.manage(12, "close", id), "el coordinador no responde", [0, 3, 3])
    fake.acks = True
    m.set("login", 7)
    eventually("con otra cuenta no conecta", lambda: not m.state["ready"] and "parámetros" in m.state["problem"])
    m.set("login", MASTER); m.set("real", 1)
    eventually("ni con una real", lambda: "demo" in m.state["problem"])
    assert not m.state["ready"] and sent(m) == [0, 3, 3] and len(m.positions) == 1


def maestra_sin_permiso(office):
    office.kill()
    fake = FakeCoordinator(office.port)
    m = office.terminal(MASTER)
    eventually("conecta", lambda: fake.all("snapshot"))
    id = m.open()
    for n, (action, fields) in enumerate([("close", {}), ("change", {"sl": 3640.0})]):
        answer = fake.manage(n + 1, action, id, **fields)
        assert not answer["sent"] and answer["reason"] == NO_MANAGE, answer
    assert fake.last("snapshot")["trade_problem"] == NO_MANAGE and not fake.last("snapshot")["trading_allowed"]
    fake.order(5, "open")
    assert "la maestra no copia" in fake.result(5)[0]["reason"]
    fake.send(type="chart", symbols=["GOLD"])
    eventually("lo demás funciona", lambda: fake.all("candles"))
    state = m.state
    assert (state["opens"], state["changes"], state["closes"], len(state["positions"])) == (0, 0, 0, 1)
    m.process.kill()

    a = office.terminal(A, manage=True)  # en una seguidora no vale de nada
    eventually("conecta la seguidora", lambda: fake.last("snapshot")["account"] == str(A))
    id = a.open()
    for n, (action, fields) in enumerate([("close", {}), ("change", {"sl": 3640.0})]):
        answer = fake.manage(n + 3, action, id, **fields)
        assert not answer["sent"] and "seguidora" in answer["reason"], answer
    state = a.state
    assert (state["opens"], state["changes"], state["closes"]) == (0, 0, 0)
    assert [(p["volume"], p["sl"], p["tp"]) for p in state["positions"]] == [(0.5, 3590, 3620)]


def gestion_sin_respuesta(office):
    office.kill()
    fake = FakeCoordinator(office.port)
    m = office.terminal(MASTER, manage=True, lose=1, result_ms=3000)
    eventually("conecta", lambda: fake.all("snapshot"))
    time.sleep(0.3)
    id = m.open()
    began = time.time()
    answer = fake.manage(1, "change", id, 6, sl=3595.0)
    assert answer["sent"] and answer["retcode"] == 10012 and time.time() - began >= 2.9, answer
    m.set("placed", 1); m.set("lose", 0)  # "colocada" no es el final: lo dice el historial
    assert fake.manage(2, "close", id)["retcode"] == 10009
    assert not m.positions and m.state["opens"] == 0


def un_cambio_cada_vez(office):
    """MT5 lleva el SL y el TP juntos: un segundo cambio con el primero en el bróker desharía ese primero."""
    office.kill()
    fake = FakeCoordinator(office.port)
    m = office.terminal(MASTER, manage=True, latency=7500)
    eventually("conecta", lambda: fake.all("snapshot"))
    time.sleep(0.3)
    id, other = m.open(), m.open(sl=3700, tp=3500, sell=1)
    levels = lambda: next((p["sl"], p["tp"]) for p in m.positions if p["id"] == id)
    def refused(number, position=id):
        answer = fake.manage(number, "change", position, tp=3650.0)
        assert not answer["sent"] and "otra petición sin resultado" in answer["reason"], answer
    fake.ask(1, "change", id, sl=3595.0)
    refused(2)
    began, hellos = time.time(), len(fake.all("hello"))
    assert m.ask("restart") == "0"  # al cambiar de gráfico sigue sin saberse, y no se olvida a los cinco segundos
    eventually("reconecta", lambda: len(fake.all("hello")) > hellos and m.state["ready"])
    eventually("pasan", lambda: time.time() - began > 5.6)
    refused(3)
    assert levels() == (3590, 3620) and fake.managed(1, 5)["retcode"] == 10009 and levels() == (3595, 3620)
    m.set("latency", 100)
    assert fake.manage(4, "change", id, tp=3650.0)["retcode"] == 10009 and levels() == (3595, 3650)

    m.set("latency", 1500)
    fake.ask(5, "close", other)
    refused(6)
    m.set("latency", 100)
    assert fake.manage(7, "close", id)["retcode"] == 10009  # cerrar siempre se puede
    assert fake.managed(5)["retcode"] == 10009 and not m.positions
    assert (m.state["changes"], m.state["closes"]) == (2, 2)

    id = m.open()
    for digits, sent in ((2, False), (5, True)):  # al redondearlo sería cero, que es quitarlo
        m.set("digits", digits)
        for field in ("sl", "tp"):
            answer = fake.manage(10 + 2 * digits + (field == "tp"), "change", id, **{field: 0.004})
            assert answer["sent"] == sent and (sent or "no es un precio posible" in answer["reason"]), answer
    assert levels() == (0.004, 0.004)


def ticket_de_otra(office):
    """El ticket de cada posición es el identificador de la otra: usar uno por otro movería o cerraría la que no es."""
    office.kill()
    fake = FakeCoordinator(office.port)
    levels = lambda t: {p["id"]: (p["volume"], p["sl"], p["tp"]) for p in t.positions}
    def crossed(t, magics=(0, 0)):
        ids = [t.open(magic=m) for m in magics]
        assert t.ask(f"cross {ids[0]} {ids[1]}") == "1"
        eventually("la foto lleva los identificadores", lambda: [p["id"] for p in fake.last("snapshot")["positions"]] == [str(i) for i in ids])
        return ids
    m = office.terminal(MASTER, manage=True)
    eventually("conecta", lambda: fake.all("snapshot"))
    time.sleep(0.3)
    id, other = crossed(m)
    assert fake.manage(1, "change", id, sl=3595.0)["retcode"] == 10009
    assert levels(m) == {id: (0.5, 3595, 3620), other: (0.5, 3590, 3620)}
    assert fake.manage(2, "close", id)["retcode"] == 10009 and levels(m) == {other: (0.5, 3590, 3620)}
    m.process.kill()

    a = office.terminal(A)
    eventually("conecta la seguidora", lambda: fake.last("snapshot")["account"] == str(A))
    time.sleep(0.3)
    id, other = crossed(a, (77, 88))
    fake.order(77, "change", 1, position=str(id), sl=3595.0)
    assert fake.result(77, 1)[0]["retcode"] == 10009 and levels(a) == {id: (0.5, 3595, 3620), other: (0.5, 3590, 3620)}
    fake.order(77, "reduce", 2, position=str(id), remaining=0.2)
    assert fake.result(77, 2)[0]["retcode"] == 10009 and levels(a) == {id: (0.2, 3595, 3620), other: (0.5, 3590, 3620)}
    fake.order(77, "close", 3, position=str(id))
    assert fake.result(77, 3)[0]["retcode"] == 10009 and levels(a) == {other: (0.5, 3590, 3620)}


class Panel:
    """Un panel conectado al coordinador real."""
    def __init__(self, office, version=2):
        self.socket, self.messages, self.last_id = socket.create_connection(("127.0.0.1", office.port)), [], 0
        threading.Thread(target=self.read, daemon=True).start()
        self.send(type="panel", version=version, key="k", read_only=False)

    def read(self):
        try:
            for line in self.socket.makefile(encoding="utf-8"): self.messages.append(json.loads(line))
        except OSError:
            pass

    def send(self, **message): self.socket.sendall((json.dumps(message) + "\n").encode())
    @property
    def state(self): return next((m for m in reversed(self.messages) if m["type"] == "state"), None)

    def ask(self, action, position, **fields):
        """La respuesta y, si es para la maestra y se acepta, cómo acabó."""
        self.last_id += 1
        id = f"p{self.last_id}"
        self.send(type="request", id=id, action=action, position=str(position), **fields)
        def answer(kind): return next((m for m in self.messages if m["type"] == kind and m["id"] == id), None)
        eventually("se contesta", lambda: answer("reply"))
        if not answer("reply")["ok"] or action == "close_copy": return answer("reply")["ok"], answer("reply")["error"]
        eventually("se sabe cómo acabó", lambda: answer("outcome"))
        return answer("outcome")["ok"], answer("outcome")["error"]


def panel_gestiona(office):
    m, a, b = office.terminal(MASTER, manage=True), office.terminal(A), office.terminal(B)
    office.settle(m, a, b)
    panel = Panel(office)
    def copied(id):
        eventually("se copia", lambda: a.copy and b.copy and office.states()[-2:] == ["Open"] * 2)
        eventually("se ve", lambda: [p["id"] for p in panel.state["accounts"][0]["positions"]] == [str(id)])
    def settled(): time.sleep(0.7)  # la foto siguiente
    id = m.open()
    copied(id)
    assert panel.ask("move", id, sl=3595.0) == (True, None)
    eventually("el SL llega a las copias", lambda: a.copy["sl"] == b.copy["sl"] == 3595)
    assert [(p["sl"], p["tp"]) for p in m.positions] == [(3595, 3620)]
    settled()
    assert panel.ask("move", id, sl=0) == (True, None)
    eventually("y se quita", lambda: a.copy["sl"] == b.copy["sl"] == 0)
    settled()
    assert panel.ask("move", id, sl=3700.0) == (False, "En una compra, el SL debe quedar por debajo del precio.")
    m.set("code", 10016)
    assert panel.ask("move", id, sl=3595.0) == (False, "El bróker lo rechazó: está demasiado cerca del precio.")
    m.set("code", 0)
    settled()

    assert panel.ask("close_copy", id, account=str(A)) == (True, None)
    eventually("se cierra solo esa", lambda: not a.copy and sorted(office.states()) == ["Closed", "Open"])
    assert b.copy and [p["id"] for p in m.positions] == [id]
    assert panel.ask("close_copy", id, account=str(A)) == (False, "Esa copia ya está cerrada en Seguidora 1.")

    m.set("latency", 7000)  # el bróker contesta cuando ya se ha dicho que no se sabe
    began = time.time()
    assert panel.ask("move", id, tp=3650.0) == (False, "No se ha podido confirmar. Mira el TP que muestra la cuenta antes de repetir.")
    assert 4.9 <= time.time() - began <= 6, time.time() - began
    eventually("se avisa al saberse", lambda: any("contestó tarde" in n["text"] and n["text"].endswith("Se hizo.") for n in panel.state["notices"]))
    m.set("latency", 100)
    settled()
    assert m.state["changes"] == 4 and m.positions[0]["tp"] == 3650, m.state  # una por petición, con la rechazada

    assert panel.ask("close", id) == (True, None)
    eventually("se cierra todo", lambda: not m.positions and not b.copy and office.states() == ["Closed"] * 2)
    settled()
    assert panel.ask("close", id) == (False, "Esa posición ya no está abierta en la maestra.")
    assert [t.state["opens"] for t in (m, a, b)] == [0, 1, 1] and m.state["closes"] == 1

    settled()
    id = m.open()
    copied(id)
    m.set("algo", 0)
    eventually("se sabe", lambda: panel.state["accounts"][0]["trade_problem"])
    ok, error = panel.ask("close", id)
    assert not ok and "trading algorítmico" in error and "Actívalo" in error, error
    m.set("algo", 1)
    eventually("se sabe", lambda: not panel.state["accounts"][0]["trade_problem"])
    assert panel.ask("close", id) == (True, None)
    eventually("se cierra todo", lambda: office.all("Closed", 2))


def cambios_seguidos(office):
    m, a, b = office.terminal(MASTER, manage=True), office.terminal(A), office.terminal(B)
    office.settle(m, a, b)
    panel = Panel(office)
    id = m.open()
    eventually("se ve", lambda: a.copy and b.copy and panel.state["accounts"][0]["positions"])
    levels = lambda: [(p["sl"], p["tp"]) for p in m.positions]
    def said(text): return [n["text"] for n in panel.state["notices"]].count("Compra de GOLD: " + text)
    late = "la maestra contestó tarde al cambio que no se pudo confirmar. Se hizo."
    def slow(latency, action, **fields):
        m.set("latency", latency)
        ok, error = panel.ask(action, id, **fields)
        assert not ok and error.startswith("No se ha podido confirmar."), error
        time.sleep(0.7)  # la foto siguiente
    def refused(latency, **fields):
        m.set("latency", latency)
        assert panel.ask("move", id, **fields) == (False, WAITING), levels()
    slow(7000, "move", sl=3595.0)
    refused(2500, tp=3650.0)
    eventually("acaba el primero", lambda: said(late) == 1)
    assert levels() == [(3595, 3620)]
    time.sleep(0.7)
    assert panel.ask("move", id, tp=3650.0) == (True, None) and levels() == [(3595, 3650)]
    time.sleep(0.7)
    slow(8000, "move", sl=3596.0)
    refused(100, tp=3660.0)
    eventually("acaba el primero", lambda: said(late) == 2)
    assert levels() == [(3596, 3650)]
    time.sleep(0.7)

    slow(7000, "close")
    refused(100, sl=3597.0)
    eventually("se cierra", lambda: not m.positions and office.all("Closed"))
    assert (m.state["changes"], m.state["closes"]) == (3, 1)
    eventually("se avisa", lambda: said("la maestra contestó tarde al cierre que no se pudo confirmar. Se hizo.") == 1)
    time.sleep(0.7)

    id = m.open()
    eventually("se ve", lambda: a.copy and b.copy and panel.state["accounts"][0]["positions"])
    slow(7000, "move", sl=3595.0)
    m.set("latency", 100)
    assert panel.ask("close", id) == (True, None) and not m.positions  # cerrar siempre se puede
    eventually("se avisa", lambda: said("se hizo el cierre pedido en la maestra.") == 1)
    eventually("el cambio llega sin posición", lambda: said("la maestra contestó tarde al cambio que no se pudo confirmar. Esa posición ya no está abierta en la maestra.") == 1)
    assert said("no se hizo el cambio pedido en la maestra. " + WAITING) == 0  # lo dice el coordinador, sin enviarla
    assert len([n for n in panel.state["notices"] if "en la maestra" in n["text"] or "la maestra contestó" in n["text"]]) == 6, panel.state["notices"]


def panel_sin_permiso(office):
    m, a, b = office.staffed()
    panel = Panel(office)
    id = m.open()
    eventually("se copia", lambda: office.all("Open"))
    eventually("se ve", lambda: panel.state["accounts"][0]["positions"])
    for action, fields in (("close", {}), ("move", {"sl": 3595.0})):
        ok, error = panel.ask(action, id, **fields)
        assert not ok and "Activa «Maestra: autorizo mover y cerrar desde el panel»" in error, error
    assert panel.ask("close_copy", id, account=str(B)) == (True, None)  # esa no depende de la maestra
    eventually("se cierra", lambda: not b.copy)
    assert m.positions and a.copy and (m.state["changes"], m.state["closes"]) == (0, 0)


LOTS = {A: '{ modo = "multiplicador", factor = 0.5 }', B: '{ modo = "proporcional" }'}
TESTS = [ciclos, corte_de_seguidora, corte_de_maestra, matar_coordinador, cerrada_durante_la_caida, respuestas_perdidas,
         respuesta_colocada_y_reinicio_del_ea, rechazos, trading_apagado,
         reinicio_con_orden_en_vuelo, cuentas_no_admitidas, cuentas_reales, lotajes, mensajes, defensas, ceros_en_las_copias,
         informa_para_el_panel, cerradas, velas, velas_sin_descargar, velas_lentas,
         maestra_gestionada, maestra_sin_permiso, gestion_sin_respuesta, un_cambio_cada_vez, panel_gestiona, panel_sin_permiso, cambios_seguidos,
         ticket_de_otra]


def run(item):
    number, test = item
    office = Office(f"{test.__name__}-{int(time.time() * 1000)}", 7900 + number, LOTS if test is lotajes else None,
                    (MASTER, A) if test is cuentas_reales else ())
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
