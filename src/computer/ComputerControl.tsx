import { useComputerStore } from "./computerStore";

export function ComputerControl() {
  const { status, busy, error, enable, disable, stop } = useComputerStore();
  const enabled = Boolean(status?.enabled && status.authorized);
  return <section className={`computer-control ${enabled ? "enabled" : "disabled"}`} aria-label="Computer Control">
    <div><strong>COMPUTER CONTROL</strong><span>{enabled ? (status?.backend === "xdg-desktop-portal" ? "ON · PORTAL AUTHORIZED" : "ON · AUTHORIZED") : "OFF"}</span></div>
    <small>{enabled ? `${status?.displayCount} display(s) · ${status?.backend}` : "No desktop input is allowed"}</small>
    <div>{enabled ? <><button onClick={() => void enable()}>Refresh authorization</button><button className="danger-button" disabled={busy} onClick={() => void stop()}>Stop now</button><button disabled={busy} onClick={() => void disable()}>Disable</button></> : <button onClick={() => void enable()}>{busy ? "Retry authorization" : "Enable for this session"}</button>}</div>
    {error ? <p role="alert">{error}</p> : null}
  </section>;
}
