/** Lo que hace siempre el copiador: `opening.rs` y `changes.rs` en core/, y `AccountProblem` en el EA. */
const RULES = [
  ["Una operación por seguidora", "Mientras una seguidora tenga algo abierto, lo que abras en la maestra no se copia en ella, ni entonces ni después."],
  ["El SL y el TP se mueven en la maestra", "Las copias abiertas la siguen."],
  ["Cuentas reales, solo con doble permiso", "Cada una se autoriza en config.toml y en su MT5. Sin los dos, no se conecta."],
];

export function Rules() {
  return (
    <section className="box" aria-label="Reglas fijas">
      <h2>Reglas fijas</h2>
      <p>No se cambian desde el panel.</p>
      <dl>{RULES.map(([name, text]) => <div key={name}><dt>{name}</dt><dd>{text}</dd></div>)}</dl>
    </section>
  );
}
