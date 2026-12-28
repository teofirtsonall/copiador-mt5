import { expect, test } from "vitest";

import type { OperationSide } from "@/lib/types";

import { account, foreign, operation } from "../../test/history";
import { scene } from "../../test/scenes";
import type { OperationView } from "./history";
import { groupsOf, reasons, span, steps } from "./story";

const NOW = new Date(2026, 11, 24, 11, 1);
const at = (day: number, hours: number, minutes = 0, seconds = 0) => new Date(2026, 11, day, hours, minutes, seconds).getTime();
const name = (id: string) => ({ [account.master]: "Maestra", [account.first]: "Ana", [account.second]: "Luis" })[id] ?? "?";
const closed = () => operation({ position: "1", opened_at: at(24, 9), closed_at: at(24, 10), profits: [1, 1, 1] });
const ends = (change: (sides: OperationSide[]) => void) => {
  const op = closed();
  change(op.sides);
  return steps(op, name, NOW).slice(3).map((s) => `${s.when} ${s.text}`);
};

test("quién cerró en la maestra, y las copias que la siguieron", () => {
  const by = (closed_by: OperationSide["closed_by"]) => ends((s) => (s[0].closed_by = closed_by))[0];
  expect((["user", "sl", "tp", "stop_out", "panel", "other"] as const).map(by)).toEqual([
    "10:00 La cierras en la maestra y se cierran las dos copias",
    "10:00 Salta el SL en la maestra y se cierran las dos copias",
    "10:00 Llega al TP en la maestra y se cierran las dos copias",
    "10:00 El bróker la cierra en la maestra por falta de margen y se cierran las dos copias",
    "10:00 La cierra en la maestra el panel u otro programa y se cierran las dos copias",
    "10:00 Se cierra en la maestra y se cierran las dos copias",
  ]);
  // Una seguía desconectada y se cerró horas después.
  expect(ends((s) => (s[2].closed_at = at(24, 13)))).toEqual([
    "10:00 La cierras en la maestra y se cierra la copia de Ana", "13:00 Se cierra la copia de Luis, tras la maestra",
  ]);
});

test("una copia que se cerró por su cuenta tiene su línea, en orden", () => {
  expect(ends((s) => {
    Object.assign(s[1], { closed_by: "tp", closed_at: at(24, 9, 30) });
    Object.assign(s[2], { closed_by: "user", closed_at: at(24, 9, 40) });
  })).toEqual(["09:30 Llega al TP en Ana", "09:40 Cierras la copia de Luis", "10:00 La cierras en la maestra"]);
  // Sin resultado en la maestra no se inventa quién cerró.
  expect(ends((s) => Object.assign(s[0], { status: "no_data", closed_at: null, closed_by: null }))).toEqual([
    "10:00 Se cierra la copia de Ana, tras la maestra", "10:00 Se cierra la copia de Luis, tras la maestra",
  ]);
});

test("motivos: los iguales juntos, y solo los de no copiarse", () => {
  expect(reasons(closed(), name)).toEqual([]); // sus copias traen `ClosedByMaster`
  const op = operation({ position: "1", opened_at: at(24, 9), closed_at: at(24, 10), profits: [1], copied: "Off" });
  expect(reasons(op, name)).toEqual([{ names: "Ana y Luis", text: "El copiador estaba apagado." }]);
  op.sides[2].reason = "Broker";
  expect(reasons(op, name).map((r) => r.names)).toEqual(["Ana", "Luis"]);
});

test("de cuándo a cuándo", () => {
  const op = closed();
  expect(span(op, NOW)).toBe("Hoy, de 09:00 a 10:00");
  op.opened_at = at(21, 23, 50);
  expect(span(op, NOW)).toBe("Lun 21, 23:50, a Hoy, 10:00");
  Object.assign(op.sides[0], { status: "open", closed_at: null });
  expect(span(op, NOW)).toBe("Lun 21, abierta a las 23:50");
  op.sides.forEach((s) => Object.assign(s, { status: "no_data", closed_at: null }));
  expect(span(op, NOW)).toBe("Lun 21, 23:50, sin hora de cierre");
  op.sides[1].closed_at = at(24, 10); // lo que cerró una copia no es el final de la operación
  expect(span(op, NOW)).toBe("Lun 21, 23:50, sin hora de cierre");
  expect(span(foreign({ position: "9", opened_at: at(23, 8), closed_at: at(23, 9), profit: 1 }), NOW)).toBe("Mié 23, de 08:00 a 09:00");
});

test("cada línea dice solo lo que pasó en su cuenta", () => {
  // En el mismo minuto que la maestra, pero la cerraste tú; y otra, al día siguiente.
  expect(ends((s) => {
    Object.assign(s[1], { closed_by: "user", closed_at: at(24, 10, 0, 10) });
    s[2].closed_at = at(25, 8);
  })).toEqual(["10:00 La cierras en la maestra", "10:00 Cierras la copia de Ana", "Vie 25, 08:00 Se cierra la copia de Luis, tras la maestra"]);
  const op = closed();
  op.sides[1].delay_ms = null;
  Object.assign(op.sides[2], { status: "not_copied", reason: "Broker" });
  expect(steps(op, name, NOW).map((s) => `${s.when} ${s.text}`)).toEqual([
    "09:00 Se abre en la maestra", "– Abierta en Ana", "10:00 La cierras en la maestra y se cierra la copia",
  ]);
  expect(steps(foreign({ position: "9", opened_at: at(24, 8), closed_at: at(24, 9), profit: 1 }), name, NOW).map((s) => s.text)).toEqual(["Se abre en Ana", "La cierras en Ana"]);
});

test("lo que no se sabe de una copia no se da por hecho", () => {
  const op: OperationView = closed();
  Object.assign(op.sides[1], { status: "unconfirmed", position: null });
  op.sides[2].status = "earlier";
  const opened = () => steps(op, name, NOW).slice(1, 3).map((s) => s.text);
  expect(opened()).toEqual(["Sin confirmar en Ana", "Abierta en Luis"]);
  // Con su posición conocida se abrió seguro: la duda es si sigue abierta.
  op.sides[1].position = "7";
  expect(opened()).toEqual(["Abierta en Ana", "Abierta en Luis"]);
});

test("hasta tres cuentas, un color para cada una; con más, las seguidoras juntas", () => {
  const { accounts } = scene();
  expect(groupsOf(accounts).map((g) => [g.name, g.accounts])).toEqual([["Maestra", ["1001"]], ["Seguidora 1", ["2001"]], ["Seguidora 2", ["2002"]]]);
  const four = [...accounts, { ...accounts[1], account: "2003" }];
  expect(groupsOf(four).map((g) => [g.name, g.accounts])).toEqual([["Maestra", ["1001"]], ["3 seguidoras", ["2001", "2002", "2003"]]]);
});
