import { money } from "@/lib/format";

/** Un resultado, con signo y color. */
export function Money({ value, unit = "" }: { value: number | null; unit?: string }) {
  const text = money(value);
  const color = text.startsWith("+") ? "up" : text.startsWith("−") ? "dn" : value === null ? "mu" : "";
  return <b className={color}>{text}{value !== null && unit}</b>;
}

export function Row({ name, children }: { name: string; children: React.ReactNode }) {
  return <div><span className="mu">{name}</span>{children}</div>;
}
