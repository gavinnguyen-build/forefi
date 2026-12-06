import Link from "next/link";
import { notFound } from "next/navigation";
import { getPool } from "@/lib/db";
import { age, formatPriceCents, formatShares, formatTs, formatUsd } from "@/lib/format";
import { errorSummary, isStuck, loadOrder, loadOrderEvents, mapLegs, stateTone, UUID_RE } from "@/lib/orders";
import { Pill } from "../../ui";

export const dynamic = "force-dynamic";

export default async function OrderPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!UUID_RE.test(id)) notFound();
  const db = getPool();
  const order = await loadOrder(db, id);
  if (!order) notFound();
  const events = await loadOrderEvents(db, id);
  const legs = mapLegs(order.legs);
  const now = new Date();

  return (
    <>
      <p><Link href="/orders">← Orders</Link></p>
      <h1>Order <span className="mono">{order.id}</span></h1>
      <p>
        <Pill tone={stateTone(order.state)}>{order.state}</Pill> {isStuck(order, now) ? <Pill tone="bad">stuck &gt; 5 min</Pill> : null}{" "}
        <span className="muted">created {formatTs(order.created_at)} ({age(order.created_at, now)} ago) · updated {age(order.updated_at, now)} ago</span>
      </p>

      <div className="tablewrap">
        <table>
          <tbody>
            <tr><th>Market</th><td>{order.event_title === order.market_title ? order.market_title : `${order.event_title} — ${order.market_title}`}</td></tr>
            <tr><th>User</th><td>@{order.user_handle} <span className="mono muted">{order.user_id}</span></td></tr>
            <tr><th>Venue</th><td>{order.venue_id}</td></tr>
            <tr><th>Side</th><td>{order.side} {order.outcome}</td></tr>
            <tr><th>Amount</th><td>{formatUsd(order.usd_micros)} for ~{formatShares(order.shares_est)} shares</td></tr>
            <tr><th>Filled</th><td>{formatUsd(order.usd_filled_micros)} · {formatShares(order.shares_filled)} shares · avg {formatPriceCents(order.avg_price_micros)}</td></tr>
            <tr><th>Attempts</th><td>{order.attempts}{order.locked_until ? ` · locked until ${formatTs(order.locked_until)}` : ""}</td></tr>
            <tr><th>Idempotency key</th><td className="mono">{order.idempotency_key}</td></tr>
            {order.copied_from_user_id ? <tr><th>Copied from</th><td className="mono">{order.copied_from_user_id}</td></tr> : null}
            <tr><th>Error</th><td className="bad">{errorSummary(order.error) ?? "—"}</td></tr>
          </tbody>
        </table>
      </div>

      <h2>Legs</h2>
      <div className="tablewrap">
        <table>
          <thead><tr><th>Step</th><th>Tx signature</th><th>Venue order id</th><th>At</th></tr></thead>
          <tbody>
            {legs.length === 0 ? <tr><td className="empty" colSpan={4}>No legs recorded.</td></tr> : null}
            {legs.map((l, i) => (
              <tr key={i}>
                <td>{l.step}</td>
                <td className="mono">{l.signature ?? (l.hasTx ? "built, not signed yet" : "—")}</td>
                <td className="mono">{l.venueOrderId ?? "—"}</td>
                <td className="nowrap">{l.at ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <h2>Events</h2>
      <div className="tablewrap">
        <table>
          <thead><tr><th>#</th><th>Time</th><th>State</th><th>Detail</th></tr></thead>
          <tbody>
            {events.length === 0 ? <tr><td className="empty" colSpan={4}>No events recorded.</td></tr> : null}
            {events.map((e) => (
              <tr key={e.id}>
                <td className="num">{e.id}</td>
                <td className="nowrap">{formatTs(e.ts)}</td>
                <td><Pill tone={stateTone(e.state)}>{e.state}</Pill></td>
                <td><pre className="rules mono">{JSON.stringify(e.detail, null, 2)}</pre></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
