import Link from "next/link";
import { getPool } from "@/lib/db";
import { age, formatUsd, shortId } from "@/lib/format";
import { errorSummary, isStuck, loadLatestOrders, loadStateCounts24h, stateTone } from "@/lib/orders";
import { Pill } from "../ui";

export const dynamic = "force-dynamic";

export default async function OrdersPage() {
  const db = getPool();
  const [orders, counts] = await Promise.all([loadLatestOrders(db, 100), loadStateCounts24h(db)]);
  const now = new Date();

  return (
    <>
      <h1>Orders</h1>
      <p className="muted">Latest 100, read-only.</p>

      <h2>Last 24h by state</h2>
      <div className="tiles">
        {counts.length === 0 ? <div className="tile muted">No orders in the last 24h.</div> : null}
        {counts.map((c) => (
          <div className="tile" key={c.state}>
            <div className="label">{c.state}</div>
            <div className={`value ${stateTone(c.state)}`}>{c.n}</div>
          </div>
        ))}
      </div>

      <div className="tablewrap">
        <table>
          <thead>
            <tr>
              <th>Order</th><th>State</th><th>Venue</th><th>User</th><th>Market</th><th>Side</th>
              <th className="num">Amount</th><th className="num">Filled</th><th className="num">Age</th><th>Error</th>
            </tr>
          </thead>
          <tbody>
            {orders.length === 0 ? <tr><td className="empty" colSpan={10}>No orders yet.</td></tr> : null}
            {orders.map((o) => (
              <tr key={o.id}>
                <td><Link className="mono" href={`/orders/${o.id}`}>{shortId(o.id)}</Link></td>
                <td>
                  <Pill tone={stateTone(o.state)}>{o.state}</Pill>
                  {isStuck(o, now) ? <> <Pill tone="bad">stuck</Pill></> : null}
                </td>
                <td>{o.venue_id}</td>
                <td>@{o.user_handle}</td>
                <td>{o.event_title === o.market_title ? o.market_title : `${o.event_title} — ${o.market_title}`}</td>
                <td className="nowrap">{o.side} {o.outcome}</td>
                <td className="num">{formatUsd(o.usd_micros)}</td>
                <td className="num">{formatUsd(o.usd_filled_micros)}</td>
                <td className="num">{age(o.created_at, now)}</td>
                <td className="bad">{errorSummary(o.error) ?? ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
