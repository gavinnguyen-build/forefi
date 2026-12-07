"""HTTP tests through ASGITransport against the throwaway database + fake executor."""

from __future__ import annotations

import json
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx

from forefi_api.context import Ctx
from forefi_api.main import create_app
from forefi_api.services import orders as orders_service

from .conftest import FakeExecutor, PushSink, assert_no_floats, auth, login, seed_event, seed_position


# ───────────── auth / me ─────────────
async def test_health_and_auth_required(client: httpx.AsyncClient) -> None:
    res = await client.get("/health")
    assert res.status_code == 200 and res.json()["db"] is True
    res = await client.get("/v1/me")
    assert res.status_code == 401 and res.json()["code"] == "unauthorized"
    res = await client.get("/v1/me", headers={"authorization": "Bearer not-a-jwt"})
    assert res.status_code == 401


async def test_dev_auth_session_upsert(client: httpx.AsyncClient, ctx: Ctx) -> None:
    res = await client.post("/v1/auth/session", headers=auth("sam"))
    assert res.status_code == 200, res.text
    me = res.json()
    assert me["handle"] == "sam" and me["onboarded"] is False and me["tracked"] is False
    assert me["avatarColor"] in ("#5CE1FF", "#FF8CB8", "#14F195", "#B98AFF", "#9FE7FF")
    assert me["oneTap"] == {"enabled": False, "available": False, "perTrade": "250000000", "perDay": "1000000000"}
    assert me["slippageBps"] == 200 and me["notifications"] == "all"
    again = (await client.post("/v1/auth/session", headers=auth("sam"))).json()
    assert again["id"] == me["id"]
    await login(client, "maya")
    assert await ctx.db.fetchval("select count(*) from users") == 2
    # Only the first dev user gets the developer wallet.
    wallets = await ctx.db.fetch("select user_id from wallets")
    assert [str(w["user_id"]) for w in wallets] == [me["id"]]


async def test_dev_auth_refused_in_production(ctx: Ctx) -> None:
    prod = ctx.settings.model_copy(update={"env": "production"})
    assert prod.dev_auth_enabled is False
    from forefi_api.auth import Authenticator

    app = create_app(ctx=Ctx(**{**ctx.__dict__, "settings": prod, "auth": Authenticator(prod, ctx.privy)}))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://api") as c:
        res = await c.post("/v1/auth/session", headers=auth("sam"))
    assert res.status_code == 401


async def test_me_patch_one_tap_onboarded(client: httpx.AsyncClient, ctx: Ctx) -> None:
    await login(client, "sam")
    await login(client, "maya")
    res = await client.patch("/v1/me", headers=auth("sam"), json={
        "handle": "Sammy", "slippageBps": 150, "positionsPublic": False, "notifications": "important",
        "region": "vn", "topics": ["crypto", "sports"]})
    assert res.status_code == 200, res.text
    me = res.json()
    assert (me["handle"], me["slippageBps"], me["positionsPublic"], me["notifications"], me["region"]) == (
        "sammy", 150, False, "important", "VN")
    taken = await client.patch("/v1/me", headers=auth("sam"), json={"handle": "maya"})
    assert taken.status_code == 422 and taken.json()["code"] == "invalid"

    grant = {"signerId": "quorum-1", "perTrade": "50000000", "perDay": "200000000"}
    off = (await client.get("/v1/me", headers=auth("sam"))).json()["oneTap"]
    assert off["available"] is False and off["enabled"] is False  # ONE_TAP_REAL_MONEY defaults to off
    refused = await client.post("/v1/me/one-tap", headers=auth("sam"), json=grant)
    assert refused.status_code == 422 and refused.json()["code"] == "invalid"
    assert await ctx.db.fetchval("select count(*) from session_grants") == 0

    flag_on = ctx.settings.model_copy(update={"one_tap_real_money": True})
    on = create_app(ctx=Ctx(**{**ctx.__dict__, "settings": flag_on}))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=on), base_url="http://api") as c:
        res = await c.post("/v1/me/one-tap", headers=auth("sam"), json=grant)
        tap = res.json()["oneTap"]
        assert tap["enabled"] is True and tap["available"] is True
        assert tap["perTrade"] == "50000000" and tap["perDay"] == "200000000"
        days = (datetime.fromisoformat(tap["expiresAt"].replace("Z", "+00:00")) - datetime.now(UTC)).days
        assert days in (29, 30)
        adv = (await c.get("/v1/me/advanced", headers=auth("sam"))).json()
        assert adv["oneTapSignerId"] == "quorum-1" and adv["address"].startswith("DevWa11et")
        assert (await c.delete("/v1/me/one-tap", headers=auth("sam"))).json()["oneTap"]["enabled"] is False
    assert (await client.post("/v1/me/onboarded", headers=auth("sam"))).json()["onboarded"] is True


# ───────────── markets ─────────────
async def test_events_list_filters_and_pagination(client: httpx.AsyncClient, ctx: Ctx) -> None:
    await seed_event(ctx.db, "BTC above $120k", volume=9_000_000)
    await seed_event(ctx.db, "Lakers win tonight", category="sports", volume=5_000_000,
                     close_in=timedelta(hours=3))
    maker = await ctx.db.fetchval("insert into users (handle) values ('rainmaker') returning id::text")
    await seed_event(ctx.db, "Rain in Hanoi tomorrow", venue="pm_amm", category="weather", volume=1_000_000,
                     creator=maker)
    # Another app's market on the same pm-AMM program: never shown (crew = Forefi markets only).
    await seed_event(ctx.db, "Stranger devnet market", venue="pm_amm", category="crew", volume=8_000_000)
    res = await client.get("/v1/events", params={"category": "trending", "limit": 2})
    assert res.status_code == 200, res.text
    page = res.json()
    assert page["total"] == 3 and [e["title"] for e in page["items"]] == ["BTC above $120k", "Lakers win tonight"]
    card = page["items"][0]
    assert card["markets"][0]["chance"] == 60 and card["markets"][0]["change24h"] == "50000"
    assert card["volume24h"] == "9000000" and card["volume"] == "90000000" and card["crew"] is False
    assert card["answerCount"] == 1 and card["isMulti"] is False
    page2 = (await client.get("/v1/events", params={"limit": 2, "cursor": page["next"]})).json()
    assert [e["title"] for e in page2["items"]] == ["Rain in Hanoi tomorrow"] and "next" not in page2
    crew = (await client.get("/v1/events", params={"category": "crew"})).json()
    assert crew["total"] == 1 and crew["items"][0]["crew"] is True
    sports = (await client.get("/v1/events", params={"category": "sports"})).json()
    assert [e["title"] for e in sports["items"]] == ["Lakers win tonight"]
    closing = (await client.get("/v1/events", params={"sort": "closing"})).json()
    assert closing["items"][0]["title"] == "Lakers win tonight"
    assert (await client.get("/v1/events", params={"sort": "nope"})).status_code == 422
    assert_no_floats(page)


async def test_event_detail_multi_normalisation_and_extras(client: httpx.AsyncClient, ctx: Ctx) -> None:
    sam = await login(client, "sam")
    maya = await login(client, "maya")
    answers: list[tuple[str, int | None, int | None]] = [
        ("Arsenal", 600_000, 500_000), ("City", 400_000, 450_000), ("Liverpool", 200_000, 200_000),
        ("Chelsea", 100_000, 100_000), ("Spurs", 100_000, 100_000), ("Villa", 100_000, 100_000)]
    eid, mids = await seed_event(ctx.db, "Who wins the league?", category="sports", markets=answers)
    for i, price in enumerate((400_000, 450_000, 520_000, 600_000)):
        await ctx.db.execute(
            "insert into price_points (market_id, ts, yes_price_micros) values ($1::uuid, $2, $3)",
            mids[0], datetime.now(UTC) - timedelta(hours=4 - i), price)
    await client.post("/v1/follow", headers=auth("sam"), json={"userId": maya})
    await seed_position(ctx.db, maya, mids[0], "yes", 100_000_000, 50_000_000)
    await seed_position(ctx.db, sam, mids[1], "no", 20_000_000, 10_000_000)
    # Two verified members of one group → "Best price · 2 markets"
    gid = await ctx.db.fetchval("insert into market_groups (canonical_title) values ('x') returning id")
    _, other = await seed_event(ctx.db, "Arsenal wins the league")
    for mid in (mids[0], other[0]):
        await ctx.db.execute(
            "insert into market_group_members (group_id, market_id, verdict, verified_by) "
            "values ($1, $2::uuid, 'same', 'auto')", gid, mid)
    await client.post(f"/v1/events/{eid}/comments", headers=auth("maya"), json={"body": "Arsenal all day"})
    await client.post(f"/v1/events/{eid}/watch", headers=auth("sam"))

    listed = (await client.get("/v1/events", headers=auth("sam"), params={"category": "sports"})).json()["items"][0]
    assert len(listed["markets"]) == 4 and listed["answerCount"] == 6  # cards carry the 4 leaders only
    assert listed["sparkline"] == [40, 45, 52, 60]
    assert listed["friendsIn"] == {"count": 1, "avatars": listed["friendsIn"]["avatars"], "outcome": "yes",
                                   "answer": "Arsenal"}

    res = await client.get(f"/v1/events/{eid}", headers=auth("sam"))
    assert res.status_code == 200, res.text
    d = res.json()
    assert len(d["markets"]) == 6  # detail carries every answer
    chances = [m["chance"] for m in d["markets"]]
    assert chances == sorted(chances, reverse=True) and 98 <= sum(chances) <= 102
    assert d["markets"][0]["title"] == "Arsenal" and d["markets"][0]["chance"] == 40
    assert d["markets"][0]["color"] == "#14F195" and d["markets"][1]["color"] == "#B98AFF"
    assert d["sources"] == 2 and d["commentCount"] == 1 and d["watching"] is True
    assert d["topComment"]["stake"] == {"outcome": "yes", "usd": "50000000"} and d["topComment"]["mine"] is False
    assert d["rules"] and "crewInfo" not in d
    pos = d["myPositions"][0]
    assert pos["outcome"] == "no" and pos["shares"] == "20000000" and pos["avgPrice"] == "500000"
    # no-bid = 990000 − 400000 = 590000 → 20 shares are worth $11.80
    assert pos["sellPrice"] == "590000" and pos["value"] == "11800000" and pos["pnlPct"] == 18
    assert_no_floats(d)

    chart = (await client.get(f"/v1/events/{eid}/chart", params={"range": "1W"})).json()
    assert len(chart["series"]) == 4 and chart["series"][0]["label"] == "Arsenal"
    assert [x["color"] for x in chart["series"]] == ["#14F195", "#B98AFF", "#5CE1FF", "#FF8CB8"]
    assert chart["changePct"] == 6 and chart["range"] == "1W"
    assert (await client.delete(f"/v1/events/{eid}/watch", headers=auth("sam"))).status_code == 200
    assert (await client.get(f"/v1/events/{uuid.uuid4()}")).status_code == 404


async def test_chart_falls_back_to_index_when_executor_is_down(
    client: httpx.AsyncClient, ctx: Ctx, fake_executor: FakeExecutor
) -> None:
    eid, mids = await seed_event(ctx.db, "BTC above $120k")
    for i, price in enumerate((500_000, 620_000)):
        await ctx.db.execute(
            "insert into price_points (market_id, ts, yes_price_micros) values ($1::uuid, $2, $3)",
            mids[0], datetime.now(UTC) - timedelta(hours=2 - i), price)
    fake_executor.down = True
    chart = (await client.get(f"/v1/events/{eid}/chart")).json()
    assert [p["c"] for p in chart["series"][0]["points"]] == [50, 62] and chart["changePct"] == 12


async def test_search(client: httpx.AsyncClient, ctx: Ctx) -> None:
    await login(client, "sam")
    await login(client, "samantha")
    await seed_event(ctx.db, "Will Bitcoin close above $120k?")
    await seed_event(ctx.db, "Lakers win tonight", category="sports")
    res = (await client.get("/v1/search", headers=auth("sam"), params={"q": "bitcoin"})).json()
    assert res["marketsTotal"] == 1 and res["markets"][0]["title"].startswith("Will Bitcoin")
    partial = (await client.get("/v1/search", params={"q": "Lak"})).json()  # ILIKE fallback
    assert partial["marketsTotal"] == 1
    people = (await client.get("/v1/search", headers=auth("sam"), params={"q": "sam"})).json()["people"]
    assert [p["handle"] for p in people] == ["sam", "samantha"] and "blurb" in people[0]
    assert (await client.get("/v1/search", params={"q": "100%_"})).json()["marketsTotal"] == 0


# ───────────── trading ─────────────
async def test_quote_and_order_proxy(client: httpx.AsyncClient, ctx: Ctx, fake_executor: FakeExecutor) -> None:
    sam = await login(client, "sam")
    eid, mids = await seed_event(ctx.db, "BTC above $120k", markets=[("BTC above $120k", 580_000, 550_000)])
    res = await client.post("/v1/quote", headers=auth("sam"),
                            json={"marketId": mids[0], "outcome": "yes", "side": "buy", "usd": "25000000"})
    assert res.status_code == 200, res.text
    q = res.json()
    assert q["usd"] == "25000000" and q["shares"] == "43103448" and q["avgPrice"] == "580000"
    assert q["payout"] == "43103448" and q["etaSeconds"] == 2 and "profit" not in q
    assert set(q) == {"quoteId", "marketId", "outcome", "side", "usd", "shares", "avgPrice", "payout",
                      "expiresAt", "etaSeconds", "breakdown"}
    assert fake_executor.calls[-1][2]["userId"] == sam

    res = await client.post("/v1/orders", headers=auth("sam"),
                            json={"quoteId": q["quoteId"], "idempotencyKey": "k1"})
    assert res.status_code == 200, res.text
    o = res.json()
    assert o["state"] == "placing" and o["eventId"] == eid and o["usd"] == "25000000" and o["avgPrice"] is None
    assert [x["label"] for x in o["steps"]] == ["Best price found · 58¢", "Placing your bet",
                                                "43 shares in your portfolio"]
    assert [x["state"] for x in o["steps"]] == ["done", "active", "todo"]
    assert "venue" not in json.dumps(o).lower() and "toSign" not in o
    # Same idempotency key → same order.
    again = await client.post("/v1/orders", headers=auth("sam"), json={"quoteId": q["quoteId"],
                                                                      "idempotencyKey": "k1"})
    assert again.json()["id"] == o["id"]
    assert await ctx.db.fetchval("select count(*) from orders") == 1

    await ctx.db.execute(
        "update orders set state = 'FILLED', shares_filled = 43000000, usd_filled_micros = 24940000, "
        "avg_price_micros = 580000 where id = $1::uuid", o["id"])
    got = (await client.get(f"/v1/orders/{o['id']}", headers=auth("sam"))).json()
    assert got["state"] == "filled" and got["sharesFilled"] == "43000000"
    assert [x["state"] for x in got["steps"]] == ["done", "done", "done"]
    await login(client, "maya")
    assert (await client.get(f"/v1/orders/{o['id']}", headers=auth("maya"))).status_code == 404
    assert_no_floats([q, o, got])


async def test_needs_signature_flow(client: httpx.AsyncClient, ctx: Ctx, fake_executor: FakeExecutor) -> None:
    await login(client, "sam")
    _, mids = await seed_event(ctx.db, "BTC above $120k")
    q = (await client.post("/v1/quote", headers=auth("sam"),
                           json={"marketId": mids[0], "outcome": "no", "side": "buy", "usd": "10000000"})).json()
    fake_executor.order_state = "NEEDS_SIGNATURE"
    o = (await client.post("/v1/orders", headers=auth("sam"), json={"quoteId": q["quoteId"],
                                                                   "idempotencyKey": "k2"})).json()
    assert o["state"] == "needs_signature" and o["toSign"] == [{"base64": "AAEC", "label": "Confirm your bet"}]
    got = (await client.get(f"/v1/orders/{o['id']}", headers=auth("sam"))).json()
    assert got["toSign"][0]["base64"] == "AAEC"
    signed = await client.post(f"/v1/orders/{o['id']}/signed", headers=auth("sam"), json={"signed": ["c2ln"]})
    assert signed.status_code == 200 and signed.json()["state"] == "placing" and "toSign" not in signed.json()


async def test_executor_errors_pass_through_with_status(
    client: httpx.AsyncClient, ctx: Ctx, fake_executor: FakeExecutor
) -> None:
    await login(client, "sam")
    _, mids = await seed_event(ctx.db, "BTC above $120k")
    body = {"marketId": mids[0], "outcome": "yes", "side": "buy", "usd": "25000000"}
    cases: list[tuple[int, dict[str, Any], int]] = [
        (400, {"code": "insufficient_balance", "message": "Need $12 more", "need": "12000000",
               "balance": "13000000", "bet": "25000000"}, 402),
        (400, {"code": "price_moved", "message": "Price moved to 66¢", "newPrice": "660000",
               "newShares": "37878787", "oldShares": "43103448", "newQuoteId": "q-2"}, 409),
        (400, {"code": "quote_expired", "message": "That price expired."}, 409),
        (403, {"code": "region_blocked", "message": "Not open in your region"}, 451),
        (400, {"code": "invalid", "message": "Bets start at $5."}, 422),
    ]
    for upstream_status, err, expected in cases:
        fake_executor.fail = {"/internal/quote": (upstream_status, err)}
        res = await client.post("/v1/quote", headers=auth("sam"), json=body)
        assert res.status_code == expected, (err["code"], res.status_code)
        assert res.json() == err
    fake_executor.fail = {"/internal/quote": (500, {"error": "stack trace with jupiter internals"})}
    res = await client.post("/v1/quote", headers=auth("sam"), json=body)
    assert res.status_code == 503 and res.json()["code"] == "unavailable" and "jupiter" not in res.text
    fake_executor.fail, fake_executor.down = {}, True
    res = await client.post("/v1/quote", headers=auth("sam"), json=body)
    assert res.status_code == 503 and res.json()["code"] == "unavailable"
    fake_executor.down = False
    res = await client.post("/v1/quote", headers=auth("sam"), json={**body, "usd": 25.5})
    assert res.status_code == 422 and res.json()["code"] == "invalid"


async def _fill(ctx: Ctx, client: httpx.AsyncClient, handle: str, market_id: str, usd: int = 25_000_000,
                outcome: str = "yes", key: str | None = None) -> str:
    q = (await client.post("/v1/quote", headers=auth(handle),
                           json={"marketId": market_id, "outcome": outcome, "side": "buy", "usd": str(usd)})).json()
    o = (await client.post("/v1/orders", headers=auth(handle),
                           json={"quoteId": q["quoteId"], "idempotencyKey": key or uuid.uuid4().hex})).json()
    await ctx.db.execute(
        "update orders set state = 'FILLED', shares_filled = shares_est, usd_filled_micros = usd_micros, "
        "avg_price_micros = $2 where id = $1::uuid", o["id"], int(q["avgPrice"]))
    return str(o["id"])


# ───────────── social ─────────────
async def test_fill_creates_one_post_and_notifies_followers(
    client: httpx.AsyncClient, ctx: Ctx, push: PushSink
) -> None:
    sam = await login(client, "sam")
    maya = await login(client, "maya")
    _, mids = await seed_event(ctx.db, "BTC above $120k")
    assert (await client.post("/v1/follow", headers=auth("maya"), json={"userId": sam})).status_code == 200
    await client.post("/v1/me/push-token", headers=auth("maya"),
                      json={"token": "ExponentPushToken[x]", "platform": "ios"})
    oid = await _fill(ctx, client, "sam", mids[0])
    # The executor announces the fill on Redis; drive the same handler directly, twice.
    for _ in range(2):
        await ctx.hub.handle(f"forefi:user:{sam}", json.dumps({"type": "order", "order": {"id": oid}}))
    assert await ctx.db.fetchval("select count(*) from posts where kind = 'trade'") == 1
    await ctx.notifier.drain()
    notes = (await client.get("/v1/me/notifications", headers=auth("maya"))).json()
    assert len(notes) == 1
    n = notes[0]
    assert n["kind"] == "follow_trade" and n["title"] == "sam bought YES · $25" and n["body"] == "BTC above $120k"
    assert n["user"]["handle"] == "sam" and n["action"] == "copy" and n["usd"] == "25000000" and n["read"] is False
    assert push.messages and push.messages[0]["to"] == "ExponentPushToken[x]"
    assert (await client.get("/v1/me", headers=auth("maya"))).json()["unreadNotifications"] == 1
    await client.post("/v1/me/notifications/read", headers=auth("maya"))
    assert (await client.get("/v1/me", headers=auth("maya"))).json()["unreadNotifications"] == 0
    assert maya != sam


async def test_push_failure_never_breaks_anything(client: httpx.AsyncClient, ctx: Ctx, push: PushSink) -> None:
    sam = await login(client, "sam")
    await client.post("/v1/me/push-token", headers=auth("sam"), json={"token": "ExponentPushToken[y]"})
    push.fail = True
    await ctx.notifier.notify(sam, "won", "You won $128", "on BTC above $120k", {"usd": "128000000"})
    await ctx.notifier.drain()
    notes = (await client.get("/v1/me/notifications", headers=auth("sam"))).json()
    assert notes[0]["title"] == "You won $128" and notes[0]["body"] == "on BTC above $120k"


async def test_feed_tabs(client: httpx.AsyncClient, ctx: Ctx) -> None:
    sam = await login(client, "sam")
    maya = await login(client, "maya")
    await login(client, "zed")
    whale = await ctx.db.fetchval(
        "insert into users (handle, kind, avatar_color) values ('whale_7xk', 'tracked', '#B98AFF') returning id")
    _, btc = await seed_event(ctx.db, "BTC above $120k", markets=[("BTC above $120k", 700_000, 500_000)])
    _, soon = await seed_event(ctx.db, "Lakers win tonight", category="sports", close_in=timedelta(hours=2),
                               volume=7_000_000)
    crew_eid, crew = await seed_event(ctx.db, "Will it rain in Hanoi?", venue="pm_amm", creator=maya)
    await ctx.db.execute(
        "insert into posts (user_id, kind, market_id, outcome, side, usd_micros, price_micros, source_ref) "
        "values ($1, 'trade', $2::uuid, 'yes', 'buy', 900000000, 640000, 'sig-1')", whale, btc[0])
    await ctx.db.execute("insert into posts (user_id, kind, market_id) values ($1::uuid, 'market_created', $2::uuid)",
                         maya, crew[0])
    oid = await _fill(ctx, client, "zed", soon[0])
    await orders_service.on_order_update(ctx, oid)

    following = (await client.get("/v1/feed", headers=auth("sam"), params={"tab": "following"})).json()
    assert following["items"] == []
    await client.post("/v1/follow", headers=auth("sam"), json={"userId": str(whale)})
    following = (await client.get("/v1/feed", headers=auth("sam"), params={"tab": "following"})).json()
    assert [i["kind"] for i in following["items"]] == ["trade"]
    t = following["items"][0]
    assert t["user"]["tracked"] is True and t["usd"] == "900000000" and t["price"] == "640000"
    assert t["event"]["title"] == "BTC above $120k" and t["market"]["chance"] == 70 and t["comments"] == 0

    foryou = (await client.get("/v1/feed", headers=auth("sam"), params={"tab": "foryou"})).json()
    kinds = [i["kind"] for i in foryou["items"]]
    assert kinds.count("trade") == 2 and kinds.count("market_created") == 1 and "hot" in kinds
    hot = next(i for i in foryou["items"] if i["kind"] == "hot")
    assert hot["event"]["title"] == "BTC above $120k" and hot["id"].startswith("hot:")  # biggest 24h mover
    created = next(i for i in foryou["items"] if i["kind"] == "market_created")
    assert created["user"]["handle"] == "maya" and created["event"]["id"] == crew_eid
    assert created["event"]["crew"] is True

    live = (await client.get("/v1/feed", headers=auth("sam"), params={"tab": "live"})).json()
    assert [i["event"]["title"] for i in live["items"]] == ["Lakers win tonight"]
    assert live["items"][0]["kind"] == "hot"
    assert_no_floats([following, foryou, live])
    assert (await client.get("/v1/feed", headers=auth("sam"), params={"tab": "x"})).status_code == 422
    assert sam


async def test_feed_pagination(client: httpx.AsyncClient, ctx: Ctx) -> None:
    await login(client, "sam")
    whale = await ctx.db.fetchval("insert into users (handle, kind) values ('whale', 'tracked') returning id")
    await client.post("/v1/follow", headers=auth("sam"), json={"userId": str(whale)})
    _, mids = await seed_event(ctx.db, "BTC above $120k")
    for i in range(25):
        await ctx.db.execute(
            "insert into posts (user_id, kind, market_id, outcome, side, usd_micros, price_micros, created_at) "
            "values ($1, 'trade', $2::uuid, 'yes', 'buy', $3, 600000, now() - make_interval(mins => $4))",
            whale, mids[0], (i + 1) * 1_000_000, i)
    p1 = (await client.get("/v1/feed", headers=auth("sam"), params={"tab": "following"})).json()
    p2 = (await client.get("/v1/feed", headers=auth("sam"), params={"tab": "following", "cursor": p1["next"]})).json()
    ids = [i["id"] for i in p1["items"] + p2["items"]]
    assert len(p1["items"]) == 20 and len(p2["items"]) == 5 and len(set(ids)) == 25 and "next" not in p2


async def test_follow_profile_sharps_leaderboard(client: httpx.AsyncClient, ctx: Ctx) -> None:
    sam = await login(client, "sam")
    maya = await login(client, "maya")
    whale = str(await ctx.db.fetchval("insert into users (handle, kind) values ('whale', 'tracked') returning id"))
    for uid, pnl, wins, losses, cat in ((maya, 500_000_000, 71, 29, "economy"), (whale, 900_000_000, 62, 38, None),
                                        (sam, -20_000_000, 3, 6, "crypto")):
        for period in ("day", "week", "season", "all"):
            await ctx.db.execute(
                "insert into user_stats (user_id, period, pnl_micros, wins, losses, top_category) "
                "values ($1::uuid, $2, $3, $4, $5, $6)", uid, period, pnl, wins, losses, cat)
    sharps = (await client.get("/v1/sharps", headers=auth("sam"))).json()
    assert [(x["handle"], x["blurb"]) for x in sharps] == [("whale", "Tracked wallet · 62% wins"),
                                                          ("maya", "Macro · 71% wins")]
    assert sharps[0]["tracked"] is True and sharps[0]["following"] is False

    assert (await client.post("/v1/follow", headers=auth("sam"), json={"userId": maya})).status_code == 200
    assert (await client.post("/v1/follow", headers=auth("sam"), json={"userId": maya})).status_code == 200
    assert (await client.post("/v1/follow", headers=auth("sam"), json={"userId": sam})).status_code == 422
    assert (await client.post("/v1/follow", headers=auth("sam"), json={"userId": str(uuid.uuid4())})).status_code == 404
    _, mids = await seed_event(ctx.db, "BTC above $120k")
    await seed_position(ctx.db, maya, mids[0], "yes", 10_000_000, 5_000_000)

    prof = (await client.get("/v1/users/maya", headers=auth("sam"))).json()
    assert prof["isFollowing"] is True and prof["followers"] == 1 and prof["isMe"] is False
    assert prof["pnl30d"] == "500000000" and prof["winRatePct"] == 71 and prof["rank"] == 2 and prof["sharp"] is True
    assert prof["settledCount"] == 100
    new = (await client.get("/v1/users/sam", headers=auth("maya"))).json()
    assert new["winRatePct"] is None and new["settledCount"] == 9  # under 10 settled → the app shows "New"
    assert [x["blurb"] for x in (await client.get("/v1/sharps", headers=auth("maya"))).json()] == [
        "Tracked wallet · 62% wins", "Crypto · New"]
    assert len(prof["positions"]) == 1 and "copying" not in prof and "autoCopy" not in prof
    await client.patch("/v1/me", headers=auth("maya"), json={"positionsPublic": False})
    hidden = (await client.get(f"/v1/users/{maya}", headers=auth("sam"))).json()
    assert hidden["positions"] is None  # hidden by the owner
    mine = (await client.get("/v1/users/maya", headers=auth("maya"))).json()
    assert mine["isMe"] is True and len(mine["positions"]) == 1 and mine["copying"] == []

    rule = {"targetId": maya, "perTrade": "10000000", "perDay": "50000000", "stopLoss": "30000000",
            "copySells": True, "active": True}
    saved = await client.put(f"/v1/copy-rules/{maya}", headers=auth("sam"), json=rule)
    assert saved.status_code == 200 and saved.json() == rule
    assert (await client.get("/v1/users/maya", headers=auth("sam"))).json()["autoCopy"] == rule
    own = (await client.get("/v1/users/sam", headers=auth("sam"))).json()
    assert [u["handle"] for u in own["copying"]] == ["maya"]
    same = await client.put(f"/v1/copy-rules/{maya}", headers=auth("sam"),
                            json={"perTrade": "same_pct", "perDay": "50000000", "stopLoss": "0",
                                  "copySells": False, "active": True})
    assert same.json()["perTrade"] == "same_pct"
    assert (await client.delete(f"/v1/copy-rules/{maya}", headers=auth("sam"))).status_code == 200
    assert await ctx.db.fetchval("select count(*) from copy_rules") == 0

    lb = (await client.get("/v1/leaderboard", headers=auth("sam"), params={"period": "week"})).json()
    assert [(r["rank"], r["user"]["handle"], r["pnl"]) for r in lb["top"]] == [
        (1, "whale", "900000000"), (2, "maya", "500000000"), (3, "sam", "-20000000")]
    assert lb["me"]["rank"] == 3 and lb["me"]["isMe"] is True and lb["period"] == "week"
    assert (await client.delete(f"/v1/follow/{maya}", headers=auth("sam"))).status_code == 200
    assert await ctx.db.fetchval("select count(*) from follows") == 0
    assert_no_floats([prof, lb, sharps])


# ───────────── auto-copy ─────────────
async def test_copy_engine_one_order_per_post_and_daily_cap(
    client: httpx.AsyncClient, ctx: Ctx, fake_executor: FakeExecutor
) -> None:
    sam = await login(client, "sam")
    maya = await login(client, "maya")
    _, mids = await seed_event(ctx.db, "BTC above $120k")
    rule = {"perTrade": "10000000", "perDay": "25000000", "stopLoss": "0", "copySells": False, "active": True}
    assert (await client.put(f"/v1/copy-rules/{maya}", headers=auth("sam"), json=rule)).status_code == 200

    async def maya_trades() -> str:
        oid = await _fill(ctx, client, "maya", mids[0])
        post = await orders_service.on_order_update(ctx, oid)
        assert post is not None
        return post

    def copies() -> Any:
        return ctx.db.fetch(
            "select idempotency_key, usd_micros, copied_from_user_id, outcome from orders "
            "where user_id = $1::uuid order by created_at", sam)

    post1 = await maya_trades()
    rows = await copies()
    assert len(rows) == 1
    assert rows[0]["idempotency_key"] == f"copy:{post1}:{sam}" and rows[0]["usd_micros"] == 10_000_000
    assert str(rows[0]["copied_from_user_id"]) == maya and rows[0]["outcome"] == "yes"
    # Replays (Redis redelivery, poller, second API instance) never place a second order.
    assert await ctx.copy_engine.process_post(post1) == []
    await ctx.copy_engine.poll_once()
    assert len(await copies()) == 1

    await maya_trades()
    assert len(await copies()) == 2  # $20 of the $25 daily cap used
    await maya_trades()
    assert len(await copies()) == 2  # a third $10 copy would break the cap → skipped

    await ctx.notifier.drain()
    titles = [n["title"] for n in (await client.get("/v1/me/notifications", headers=auth("maya"))).json()]
    assert titles.count("sam copied your trade") == 2
    # A copy does not fan out again: sam's own copies made no further copies or posts by the engine.
    assert await ctx.db.fetchval("select count(*) from orders where user_id = $1::uuid", maya) == 3


async def test_copy_engine_sells_stop_loss_and_tracked_wallets(
    client: httpx.AsyncClient, ctx: Ctx, fake_executor: FakeExecutor
) -> None:
    sam = await login(client, "sam")
    whale = str(await ctx.db.fetchval("insert into users (handle, kind) values ('whale', 'tracked') returning id"))
    _, mids = await seed_event(ctx.db, "BTC above $120k")
    rule = {"perTrade": "10000000", "perDay": "100000000", "stopLoss": "5000000", "copySells": False,
            "active": True}
    await client.put(f"/v1/copy-rules/{whale}", headers=auth("sam"), json=rule)

    async def whale_post(side: str, ref: str) -> None:
        await ctx.db.execute(
            "insert into posts (user_id, kind, market_id, outcome, side, usd_micros, price_micros, source_ref) "
            "values ($1::uuid, 'trade', $2::uuid, 'yes', $3, 500000000, 600000, $4)", whale, mids[0], side, ref)

    await whale_post("buy", "sig-a")
    await ctx.copy_engine.poll_once()  # the poller picks up posts written by the indexer
    assert await ctx.db.fetchval("select count(*) from orders where user_id = $1::uuid", sam) == 1

    await seed_position(ctx.db, sam, mids[0], "yes", 16_000_000, 10_000_000)
    await whale_post("sell", "sig-b")
    await ctx.copy_engine.poll_once()
    assert await ctx.db.fetchval("select count(*) from orders where user_id = $1::uuid", sam) == 1  # copySells off
    await client.put(f"/v1/copy-rules/{whale}", headers=auth("sam"), json={**rule, "copySells": True})
    await whale_post("sell", "sig-c")
    await ctx.copy_engine.poll_once()
    sells = await ctx.db.fetch("select shares_est from orders where user_id = $1::uuid and side = 'sell'", sam)
    assert [r["shares_est"] for r in sells] == [16_000_000]

    # Position now worth 16 × 10¢ = $1.60 against $10 paid → down $8.40 ≥ the $5 stop-loss.
    await ctx.db.execute("update markets set yes_price_micros = 110000, yes_bid_micros = 100000 where id = $1::uuid",
                         mids[0])
    await whale_post("buy", "sig-d")
    await ctx.copy_engine.poll_once()
    assert await ctx.db.fetchval("select count(*) from orders where user_id = $1::uuid and side = 'buy'", sam) == 1
    assert await ctx.db.fetchval("select active from copy_rules where user_id = $1::uuid", sam) is False


# ───────────── crew ─────────────
def _crew_req(**over: Any) -> dict[str, Any]:
    now = datetime.now(UTC)
    at = (now + timedelta(days=2)).replace(second=0, microsecond=0)
    req: dict[str, Any] = {
        "question": "Will it rain in Hanoi on Friday?", "answers": "yes_no", "category": "weather",
        "yesIf": "Anything: the server writes the rule.",
        "settledBy": {"kind": "price_feed", "symbol": "BTC", "op": ">", "value": "45000", "at": at.isoformat()},
        "tradingStops": (now + timedelta(days=2)).isoformat(), "resultBy": (now + timedelta(days=3)).isoformat(),
        "startingOddsPct": 40, "seed": "20000000", "visibility": "everyone", "tagged": [],
    }
    req.update(over)
    return req


async def test_crew_check(client: httpx.AsyncClient, ctx: Ctx) -> None:
    await login(client, "sam")
    await seed_event(ctx.db, "Rain in Hanoi this Friday")
    ok = (await client.post("/v1/crew/check", headers=auth("sam"), json=_crew_req())).json()
    assert ok["ok"] is True and ok["total"] == "20000000" and ok["creatorFeePct"] == 1 and "reason" not in ok
    assert ok["creatorEarnings"] == "0"
    assert ok["similar"]["title"] == "Rain in Hanoi this Friday"
    past = (datetime.now(UTC) - timedelta(hours=1)).isoformat()
    bad: list[dict[str, Any]] = [
        {"question": "Short?"}, {"startingOddsPct": 0},
        {"startingOddsPct": 100}, {"seed": "1000000"},
        {"question": "Will the mayor be killed before Friday?"},
        {"visibility": "tagged"},
        {"settledBy": {"kind": "price_feed", "symbol": "NOPE", "op": ">", "value": "1", "at": past}},
        {"settledBy": {"kind": "price_feed", "symbol": "BTC", "op": ">", "value": "1"}},  # no read time
    ]
    for over in bad:
        res = (await client.post("/v1/crew/check", headers=auth("sam"), json=_crew_req(**over))).json()
        assert res["ok"] is False and res["reason"], over
    # No honesty bond on data markets (D6): an older client's `bond` is ignored, never added to the total.
    legacy_client = (await client.post("/v1/crew/check", headers=auth("sam"), json=_crew_req(bond="5000000"))).json()
    assert legacy_client["ok"] is True and legacy_client["total"] == "20000000"
    assert (await client.post("/v1/crew/check", headers=auth("sam"), json=_crew_req(bond="0"))).json()["ok"] is True
    # Times, answers and the rule come from the data: what the client sends there is ignored.
    ignored = (await client.post("/v1/crew/check", headers=auth("sam"), json=_crew_req(
        tradingStops=past, resultBy=past, answers=["Only one"], yesIf="x"))).json()
    assert ignored["ok"] is True, ignored
    # A public link is no longer a way to settle a market (D6): rejected by the contract itself.
    link = await client.post("/v1/crew/check", headers=auth("sam"),
                             json=_crew_req(settledBy={"kind": "source", "url": "https://example.org"}))
    assert link.status_code == 422
    created = await client.post("/v1/crew/markets", headers=auth("sam"),
                                json=_crew_req(seed="1000000", idempotencyKey="c0"))
    assert created.status_code == 422 and created.json()["code"] == "invalid"


async def test_crew_create_resolve_dispute_phases(
    client: httpx.AsyncClient, ctx: Ctx, fake_executor: FakeExecutor
) -> None:
    sam = await login(client, "sam")
    maya = await login(client, "maya")
    zed = await login(client, "zed")
    res = await client.post("/v1/crew/markets", headers=auth("sam"),
                            json=_crew_req(idempotencyKey="c1", visibility="tagged", tagged=[maya]))
    assert res.status_code == 200, res.text
    event_id = res.json()["eventId"]
    sent = next(c for c in fake_executor.calls if c[1] == "/internal/crew/markets")[2]
    assert sent["userId"] == sam and sent["idempotencyKey"] == "c1" and sent["req"]["seed"] == "20000000"
    assert "bond" not in sent["req"]
    assert "idempotencyKey" not in sent["req"]
    # The server wrote the rule, category and times from the data choice, not what the client sent.
    assert sent["req"]["yesIf"].startswith("Resolves YES if the Pyth Crypto.BTC/USD price published for ")
    assert sent["req"]["category"] == "crypto" and sent["req"]["settledBy"]["feedId"].startswith("e62df6c8")
    assert sent["req"]["tradingStops"] == sent["req"]["settledBy"]["at"]
    assert await ctx.db.fetchval("select count(*) from posts where kind = 'market_created'") == 1
    await ctx.notifier.drain()
    note = (await client.get("/v1/me/notifications", headers=auth("maya"))).json()[0]
    assert note["kind"] == "challenge" and note["title"] == "sam challenged you" and note["eventId"] == event_id
    # Tagged-only: maya sees it, zed does not.
    assert (await client.get(f"/v1/events/{event_id}", headers=auth("maya"))).status_code == 200
    assert (await client.get(f"/v1/events/{event_id}", headers=auth("zed"))).status_code == 404
    assert (await client.get("/v1/events", headers=auth("zed"), params={"category": "crew"})).json()["total"] == 0

    d = (await client.get(f"/v1/events/{event_id}", headers=auth("sam"))).json()
    info = d["crewInfo"]
    market_id = info["marketId"]
    assert d["crew"] is True and d["creator"]["handle"] == "sam"
    assert info["phase"] == "trading" and info["pool"] == "20000000" and info["bond"] == "0"
    assert info["settledBy"] == "BTC > 45000" and info["canResolve"] is False and info["canDispute"] is False
    mode = await ctx.db.fetchval("select resolution_mode from pm_amm_markets where market_id = $1::uuid", market_id)
    assert mode == "oracle"

    # A data market settles itself: after trading stops nobody can pick the answer.
    await ctx.db.execute("update markets set close_time = now() - interval '1 minute' where id = $1::uuid", market_id)
    auto = (await client.get(f"/v1/events/{event_id}", headers=auth("sam"))).json()["crewInfo"]
    assert auto["phase"] == "awaiting_result" and auto["canResolve"] is False
    refused = await client.post(f"/v1/crew/markets/{market_id}/resolve", headers=auth("sam"), json={"outcome": "yes"})
    assert refused.status_code == 422 and "settles itself" in refused.json()["message"]

    # Legacy markets (a public link, before D6) keep the propose + dispute flow.
    await ctx.db.execute(
        "update pm_amm_markets set resolution_mode = 'source', bond_micros = 5000000, "
        "resolution_detail = resolution_detail || $2::jsonb where market_id = $1::uuid", market_id,
        {"settledBy": {"kind": "source", "url": "https://www.weather.example/hanoi"}})
    await ctx.db.execute("update markets set close_time = now() + interval '1 hour' where id = $1::uuid", market_id)
    legacy = (await client.get(f"/v1/events/{event_id}", headers=auth("sam"))).json()["crewInfo"]
    assert legacy["settledBy"] == "weather.example" and legacy["bond"] == "5000000"  # legacy rows keep their bond

    early = await client.post(f"/v1/crew/markets/{market_id}/resolve", headers=auth("sam"),
                              json={"outcome": "yes", "proofUrl": "https://proof.example/1"})
    assert early.status_code == 422  # trading still open
    await ctx.db.execute("update markets set close_time = now() - interval '1 minute' where id = $1::uuid", market_id)
    await seed_position(ctx.db, maya, market_id, "no", 5_000_000, 3_000_000, venue="pm_amm")
    waiting = (await client.get(f"/v1/events/{event_id}", headers=auth("sam"))).json()["crewInfo"]
    assert waiting["phase"] == "awaiting_result" and waiting["canResolve"] is True
    not_creator = await client.post(f"/v1/crew/markets/{market_id}/resolve", headers=auth("maya"),
                                    json={"outcome": "yes"})
    assert not_creator.status_code == 403

    res = await client.post(f"/v1/crew/markets/{market_id}/resolve", headers=auth("sam"),
                            json={"outcome": "yes", "proofUrl": "https://proof.example/1"})
    assert res.status_code == 200, res.text
    proposed = res.json()
    assert proposed["phase"] == "proposed" and proposed["proposedOutcome"] == "yes" and not proposed["canDispute"]
    left = datetime.fromisoformat(proposed["disputeDeadline"].replace("Z", "+00:00")) - datetime.now(UTC)
    assert timedelta(hours=23, minutes=59) < left <= timedelta(hours=24)
    again = await client.post(f"/v1/crew/markets/{market_id}/resolve", headers=auth("sam"), json={"outcome": "no"})
    assert again.status_code == 422
    await ctx.notifier.drain()
    holder = (await client.get("/v1/me/notifications", headers=auth("maya"))).json()[0]
    assert holder["kind"] == "dispute" and holder["title"] == "sam says YES"
    maya_view = (await client.get(f"/v1/events/{event_id}", headers=auth("maya"))).json()["crewInfo"]
    assert maya_view["canDispute"] is True and maya_view["canResolve"] is False

    own = await client.post(f"/v1/crew/markets/{market_id}/dispute", headers=auth("sam"), json={"why": "no"})
    assert own.status_code == 403
    res = await client.post(f"/v1/crew/markets/{market_id}/dispute", headers=auth("maya"),
                            json={"why": "It stayed dry all day.", "proofUrl": "https://proof.example/2"})
    assert res.status_code == 200 and res.json()["phase"] == "disputed"
    row = await ctx.db.fetchrow("select * from disputes")
    assert row["claim"] == "no" and row["bond_micros"] == 5_000_000 and str(row["reporter_id"]) == maya
    twice = await client.post(f"/v1/crew/markets/{market_id}/dispute", headers=auth("maya"), json={"why": "again"})
    assert twice.status_code == 422
    await ctx.notifier.drain()
    creator_note = (await client.get("/v1/me/notifications", headers=auth("sam"))).json()[0]
    assert creator_note["kind"] == "dispute" and creator_note["title"] == "maya disputed your result"

    await ctx.db.execute("update pm_amm_markets set outcome = 'yes' where market_id = $1::uuid", market_id)
    done = (await client.get(f"/v1/events/{event_id}", headers=auth("sam"))).json()["crewInfo"]
    assert done["phase"] == "resolved" and done["canResolve"] is False
    made = (await client.get("/v1/me/portfolio", headers=auth("sam"))).json()["made"]
    assert len(made) == 1 and made[0]["phase"] == "resolved" and made[0]["chance"] == 40
    assert zed


async def test_crew_liquidity(client: httpx.AsyncClient, ctx: Ctx) -> None:
    await login(client, "sam")
    res = await client.post("/v1/crew/markets", headers=auth("sam"), json=_crew_req(idempotencyKey="c2"))
    info = (await client.get(f"/v1/events/{res.json()['eventId']}", headers=auth("sam"))).json()["crewInfo"]
    q = await client.get(f"/v1/crew/markets/{info['marketId']}/liquidity", headers=auth("sam"),
                         params={"usd": "10000000"})
    assert q.status_code == 200, q.text
    assert q.json()["pool"] == "50000000" and q.json()["poolAfter"] == "60000000"
    bad = await client.get(f"/v1/crew/markets/{info['marketId']}/liquidity", headers=auth("sam"),
                           params={"usd": "1.5"})
    assert bad.status_code == 422


# ───────────── portfolio / wallet ─────────────
async def test_portfolio_and_balance_math(client: httpx.AsyncClient, ctx: Ctx, fake_executor: FakeExecutor) -> None:
    sam = await login(client, "sam")
    fake_executor.balances[sam] = 120_500_000
    _, a = await seed_event(ctx.db, "BTC above $120k", markets=[("BTC above $120k", 600_000, 550_000)])
    _, b = await seed_event(ctx.db, "Lakers win tonight", markets=[("Lakers win tonight", 300_000, 300_000)])
    _, c = await seed_event(ctx.db, "Old market")
    await ctx.db.execute("update markets set status = 'resolved', result = 'yes' where id = $1::uuid", c[0])
    await seed_position(ctx.db, sam, a[0], "yes", 100_000_000, 50_000_000)  # bid 59¢ → $59.00
    await seed_position(ctx.db, sam, b[0], "no", 10_000_000, 8_000_000)  # no-bid 69¢ → $6.90
    await seed_position(ctx.db, sam, c[0], "yes", 9_000_000, 1_000_000)  # resolved: not an open position
    for won, cost, payout in ((True, 30_000_000, 75_000_000), (False, 20_000_000, 0)):
        _, m = await seed_event(ctx.db, f"Settled {won}")
        await ctx.db.execute(
            "insert into settlements (user_id, market_id, outcome, shares, cost_micros, payout_micros, won) "
            "values ($1::uuid, $2::uuid, 'yes', 75000000, $3, $4, $5)", sam, m[0], cost, payout, won)
    q = (await client.post("/v1/quote", headers=auth("sam"),
                           json={"marketId": a[0], "outcome": "yes", "side": "buy", "usd": "12000000"})).json()
    pending = (await client.post("/v1/orders", headers=auth("sam"),
                                 json={"quoteId": q["quoteId"], "idempotencyKey": "p1"})).json()

    bal = (await client.get("/v1/me/balance", headers=auth("sam"))).json()
    assert bal == {"available": "120500000", "inBets": "65900000",
                   "inProgress": {"count": 1, "amount": "12000000", "orderId": pending["id"]}}

    p = (await client.get("/v1/me/portfolio", headers=auth("sam"))).json()
    assert p["value"] == "65900000" and p["pnl"] == "7900000"  # (59 − 50) + (6.90 − 8)
    assert {(x["eventTitle"], x["value"], x["pnlPct"]) for x in p["open"]} == {
        ("BTC above $120k", "59000000", 18), ("Lakers win tonight", "6900000", -14)}
    assert [o["id"] for o in p["pending"]] == [pending["id"]]
    assert len(p["settled"]) == 2
    win = p["winBanner"]
    assert win["won"] is True and win["paid"] == "30000000" and win["got"] == "75000000"
    assert win["pnl"] == "45000000" and win["roiPct"] == 150 and win["seen"] is False and win["result"] == "yes"
    lost = next(x for x in p["settled"] if not x["won"])
    assert lost["pnl"] == "-20000000" and lost["roiPct"] == -100 and lost["result"] == "no"

    one = await client.get(f"/v1/settlements/{win['id']}", headers=auth("sam"))
    assert one.status_code == 200 and one.json()["id"] == win["id"]
    assert (await client.post(f"/v1/settlements/{win['id']}/seen", headers=auth("sam"))).status_code == 200
    assert "winBanner" not in (await client.get("/v1/me/portfolio", headers=auth("sam"))).json()
    await login(client, "maya")
    assert (await client.get(f"/v1/settlements/{win['id']}", headers=auth("maya"))).status_code == 404

    # Executor down: the last known balance is not available without Redis → 0, and nothing crashes.
    fake_executor.down = True
    assert (await client.get("/v1/me/balance", headers=auth("sam"))).json()["available"] == "0"
    assert_no_floats([bal, p])


async def test_wallet_history_and_advanced(client: httpx.AsyncClient, ctx: Ctx, fake_executor: FakeExecutor) -> None:
    sam = await login(client, "sam")
    maya = await login(client, "maya")
    _, mids = await seed_event(ctx.db, "BTC above $120k")
    q = (await client.post("/v1/quote", headers=auth("sam"),
                           json={"marketId": mids[0], "outcome": "yes", "side": "buy", "usd": "25000000"})).json()
    o = (await client.post("/v1/orders", headers=auth("sam"),
                           json={"quoteId": q["quoteId"], "idempotencyKey": "w1", "copiedFrom": maya})).json()
    assert o["copiedFrom"]["handle"] == "maya"
    await ctx.db.execute(
        """update orders set state = 'RECONCILED', shares_filled = shares_est, usd_filled_micros = usd_micros,
                  legs = '[{"step":"buy","tx":"AQID","signature":"5igABC"}]'::jsonb where id = $1::uuid""", o["id"])
    await ctx.db.execute(
        "insert into deposits (user_id, method, provider, amount_micros, status) "
        "values ($1::uuid, 'apple_pay', 'privy_funding', 100000000, 'done')", sam)
    await ctx.db.execute(
        "insert into withdrawals (user_id, to_address, amount_micros, status, tx) "
        "values ($1::uuid, 'So1anaAddr', 40000000, 'done', '5igXYZ')", sam)
    w = (await client.get("/v1/me/wallet", headers=auth("sam"))).json()
    rows = {r["kind"]: r for r in w["history"]}
    assert set(rows) == {"bought", "added", "withdrew"}
    assert rows["bought"]["title"] == "BTC above $120k" and rows["bought"]["amount"] == "-25000000"
    assert rows["bought"]["sub"] == "Today · 41 shares · copied maya" and rows["bought"]["category"] == "crypto"
    assert rows["added"]["title"] == "Apple Pay" and rows["added"]["amount"] == "100000000"
    assert rows["withdrew"]["amount"] == "-40000000"
    # The "See all activity" link opens the wallet on Solana Explorer (a URL, never shown as text).
    assert w["explorerUrl"] == "https://explorer.solana.com/address/DevWa11et1111111111111111111111111111111111"
    # Nothing technical on the main screens…
    flat = json.dumps({k: v for k, v in w.items() if k != "explorerUrl"}).lower()
    for word in ("5ig", "so1anaaddr", "jupiter", "solana", "usdc", "venue", "signature"):
        assert word not in flat, word
    # …only in Settings → Advanced.
    adv = (await client.get("/v1/me/advanced", headers=auth("sam"))).json()
    first = adv["orders"][0]
    assert first.pop("at")
    assert first == {"id": o["id"], "venue": "jupiter", "title": "BTC above $120k", "action": "Buy YES",
                     "usd": "25000000", "demo": False, "legs": [
        {"step": "buy", "signature": "5igABC", "explorerUrl": "https://explorer.solana.com/tx/5igABC"}]}
    assert_no_floats(w)
    # A settled market the user held both answers of: its settle signature is listed once, plus the collect.
    await ctx.db.execute(
        "insert into pm_amm_markets (market_id, creator_id, seed_micros, initial_price_bps, resolution_mode, "
        "resolved_tx) values ($1::uuid, $2::uuid, 25000000, 5000, 'oracle', '5igRES')", mids[0], sam)
    for outcome, won, tx in (("yes", True, "5igCLM"), ("no", False, None)):
        await ctx.db.execute(
            "insert into settlements (user_id, market_id, outcome, shares, cost_micros, payout_micros, won, "
            "redeem_state, redeem_tx) values ($1::uuid, $2::uuid, $3, 1000000, 500000, $4, $5, 'done', $6)",
            sam, mids[0], outcome, 1000000 if won else 0, won, tx)
    adv = (await client.get("/v1/me/advanced", headers=auth("sam"))).json()
    sigs = [leg["signature"] for o in adv["orders"] for leg in o["legs"]]
    assert sigs.count("5igRES") == 1 and sigs.count("5igCLM") == 1


# ───────────── money ─────────────
async def test_deposit_and_withdraw(client: httpx.AsyncClient, ctx: Ctx, fake_executor: FakeExecutor) -> None:
    await login(client, "sam")
    await login(client, "maya")  # no wallet
    res = await client.post("/v1/deposit/intent", headers=auth("sam"), json={"method": "crypto",
                                                                           "amount": "50000000"})
    assert res.status_code == 503 and res.json()["code"] == "unavailable"  # no RELAY_API_KEY
    res = await client.post("/v1/deposit/intent", headers=auth("sam"), json={"method": "apple_pay",
                                                                           "amount": "25000000"})
    assert res.status_code == 200, res.text
    intent = res.json()
    assert intent["status"] == "pending" and intent["amount"] == "25000000" and "address" not in intent
    assert intent["funding"] == {"handler": "privy_fund_solana_wallet",
                                 "address": "DevWa11et1111111111111111111111111111111111", "asset": "USDC",
                                 "amount": "25", "paymentMethod": "apple_pay"}
    polled = (await client.get(f"/v1/deposit/{intent['id']}", headers=auth("sam"))).json()
    assert polled["status"] == "pending"
    await ctx.db.execute("update deposits set created_at = now() - interval '2 hours'")
    assert (await client.get(f"/v1/deposit/{intent['id']}", headers=auth("sam"))).json()["status"] == "expired"
    assert (await client.get(f"/v1/deposit/{intent['id']}", headers=auth("maya"))).status_code == 404
    assert (await client.post("/v1/deposit/intent", headers=auth("maya"),
                              json={"method": "card", "amount": "25000000"})).status_code == 503
    assert (await client.post("/v1/deposit/intent", headers=auth("sam"),
                              json={"method": "card", "amount": "100"})).status_code == 422

    to = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"
    res = await client.post("/v1/withdraw", headers=auth("sam"), json={"amount": "40000000", "toAddress": to})
    assert res.status_code == 200, res.text
    intent = res.json()
    assert intent["toSign"] == {"base64": "AAEC", "label": "Send money"}  # always signed on the device
    done = await client.post(f"/v1/withdraw/{intent['id']}/signed", headers=auth("sam"), json={"signed": "c2ln"})
    assert done.status_code == 200 and done.json() == {"status": "sent"}
    assert (await client.post(f"/v1/withdraw/{intent['id']}/signed", headers=auth("maya"),
                              json={"signed": "c2ln"})).status_code == 404
    assert (await client.post("/v1/withdraw", headers=auth("sam"),
                              json={"amount": "40000000", "toAddress": "0xnot-an-address"})).status_code == 422


async def test_relay_deposit_provider(client: httpx.AsyncClient, ctx: Ctx) -> None:
    from forefi_api.services.deposit import RelayDepositProvider

    seen: list[httpx.Request] = []
    status = {"value": "waiting"}

    def relay(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        if request.url.path == "/quote/v3":
            return httpx.Response(200, json={"requestId": "0xreq", "steps": [
                {"id": "deposit", "depositAddress": {"address": "0xa376ee4e91f27a86f738d6eab768d8d5703ef798"}}]})
        if request.url.path == "/requests/v3":
            return httpx.Response(200, json={"requests": [{"id": "0xfill"}]})
        body: dict[str, Any] = {"status": status["value"]}
        if status["value"] == "success":
            body["txHashes"] = ["dest"]
        return httpx.Response(200, json=body)

    provider = RelayDepositProvider("relay-key", transport=httpx.MockTransport(relay))
    app = create_app(ctx=Ctx(**{**ctx.__dict__, "deposit_provider": provider}))
    await login(client, "sam")
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://api") as c:
        res = await c.post("/v1/deposit/intent", headers=auth("sam"), json={"method": "crypto",
                                                                          "amount": "50000000"})
        assert res.status_code == 200, res.text
        intent = res.json()
        assert intent["address"] == "0xa376ee4e91f27a86f738d6eab768d8d5703ef798"
        assert intent["network"] == "Base · USDC" and intent["status"] == "pending" and "funding" not in intent
        sent = json.loads(seen[0].content)
        assert seen[0].headers["x-api-key"] == "relay-key" and sent["useDepositAddress"] is True
        assert sent["recipient"].startswith("DevWa11et") and sent["amount"] == "50000000"
        assert (await c.get(f"/v1/deposit/{intent['id']}", headers=auth("sam"))).json()["status"] == "pending"
        status["value"] = "pending"
        assert (await c.get(f"/v1/deposit/{intent['id']}", headers=auth("sam"))).json()["status"] == "processing"
        status["value"] = "success"
        assert (await c.get(f"/v1/deposit/{intent['id']}", headers=auth("sam"))).json()["status"] == "done"
    await provider.aclose()


# ───────────── coverage ─────────────
async def test_coverage_counts_tradable_markets_per_source(client: httpx.AsyncClient, ctx: Ctx) -> None:
    empty = (await client.get("/v1/coverage")).json()
    assert empty["total"] == 0 and [(x["source"], x["label"], x["markets"]) for x in empty["sources"]] == [
        ("polymarket", "Polymarket", 0), ("forecast", "Forecast", 0), ("crew", "Crew", 0), ("world", "World", 0)]
    assert empty["sources"][3]["note"] == "Coming soon" and empty["sources"][0]["updatedAt"] is None

    # Fallback: a live count of open markets in our own index, per events.provider.
    await seed_event(ctx.db, "BTC above $120k", markets=[("A", 500_000, None), ("B", 400_000, None)])
    crew_eid, _ = await seed_event(ctx.db, "Rain in Hanoi?", venue="pm_amm")
    await seed_event(ctx.db, "Already over", close_in=timedelta(hours=-1))  # closed: not tradable
    await ctx.db.execute("update events set provider = 'crew' where id = $1::uuid", crew_eid)
    res = await client.get("/v1/coverage")  # no auth header
    assert res.status_code == 200
    cov = res.json()
    assert [(x["label"], x["markets"]) for x in cov["sources"]] == [
        ("Polymarket", 2), ("Forecast", 0), ("Crew", 1), ("World", 0)]
    assert cov["total"] == 3 and cov["sources"][0]["updatedAt"] is not None

    # The indexer's latest snapshot wins over the live count, source by source.
    for by_source, age in (({"polymarket": 10}, 2), ({"polymarket": 12_000, "bisonfi": {"markets": 24}}, 0)):
        await ctx.db.execute(
            "insert into coverage_snapshots (venue_id, total_active, indexed, by_source, ts) "
            "values ('jupiter', 0, 0, $1::jsonb, now() - make_interval(hours => $2))", by_source, age)
    cov = (await client.get("/v1/coverage")).json()
    assert [(x["label"], x["markets"]) for x in cov["sources"]] == [
        ("Polymarket", 12_000), ("Forecast", 24), ("Crew", 1), ("World", 0)]
    assert cov["total"] == 12_025 and "pct" not in res.text
    for internal in ("jupiter", "bisonfi", "pm_amm", "dflow", "Kalshi"):
        assert internal not in res.text
    assert_no_floats(cov)


async def test_world_mock_events_are_tagged_demo_and_never_counted(client: httpx.AsyncClient, ctx: Ctx) -> None:
    real_eid, _ = await seed_event(ctx.db, "Real market", markets=[("A", 500_000, None)])
    demo_eid, _ = await seed_event(ctx.db, "Arsenal vs Chelsea", venue="world", category="sports",
                                   markets=[("Arsenal", 470_000, None), ("Draw", 270_000, None)])
    await ctx.db.execute(
        """update events set provider = 'world', meta = meta || '{"demo": true}'::jsonb
           where id = $1::uuid""", demo_eid)

    cards = {c["id"]: c for c in (await client.get("/v1/events")).json()["items"]}
    assert cards[demo_eid]["demo"] is True and cards[demo_eid]["source"] == "world"
    assert "demo" not in cards[real_eid]  # omitted, not false
    detail = (await client.get(f"/v1/events/{demo_eid}")).json()
    assert detail["demo"] is True

    cov = (await client.get("/v1/coverage")).json()
    world = next(x for x in cov["sources"] if x["source"] == "world")
    assert world["markets"] == 0 and world["note"] == "Demo"
    assert cov["total"] == 1  # only the real market

    # A stale demo flag is cleared by the live indexer writing demo=false.
    await ctx.db.execute("""update events set meta = meta || '{"demo": false}'::jsonb where id = $1::uuid""", demo_eid)
    cards = {c["id"]: c for c in (await client.get("/v1/events")).json()["items"]}
    assert "demo" not in cards[demo_eid]


# ───────────── Quick rounds ─────────────
async def seed_round(db: Any, asset: str = "BTC", duration: int = 5, closes_in: timedelta = timedelta(minutes=3),
                     up_price: int = 520_000) -> tuple[str, str]:
    """A Jupiter Forecast round as the indexer writes it: one Yes/No market, UP = yes, DOWN = no."""
    eid, mids = await seed_event(db, f"{asset} up or down · {duration} min", markets=[("Up", up_price, None)],
                                 close_in=closes_in)
    vmid = await db.fetchval("select venue_market_id from markets where id = $1::uuid", mids[0])
    now = datetime.now(UTC)
    opens = now + closes_in - timedelta(minutes=duration)
    rnd = {"asset": asset, "durationMin": duration, "opensAt": opens.isoformat(),
           "closesAt": (now + closes_in).isoformat(),
           "up": {"venueMarketId": vmid, "outcome": "yes"}, "down": {"venueMarketId": vmid, "outcome": "no"}}
    await db.execute("update events set provider = 'bisonfi', round = $2::jsonb where id = $1::uuid", eid, rnd)
    await db.execute("update markets set meta = '{\"minUsdMicros\": \"5000000\"}'::jsonb where id = $1::uuid",
                     mids[0])
    return eid, mids[0]


async def test_rounds_route_feed_live_and_min_usd(client: httpx.AsyncClient, ctx: Ctx) -> None:
    await login(client, "sam")
    assert (await client.get("/v1/rounds")).json() == {"items": []}
    late, late_mid = await seed_round(ctx.db, "BTC", 15, timedelta(minutes=12))
    soon, soon_mid = await seed_round(ctx.db, "BTC", 5, timedelta(minutes=2), up_price=610_000)
    spcx, _ = await seed_round(ctx.db, "SPCX", 5, timedelta(minutes=4))
    await seed_round(ctx.db, "BTC", 5, timedelta(minutes=-1))  # already closed
    await seed_event(ctx.db, "Lakers win tonight", category="sports", close_in=timedelta(hours=2))
    broken, _ = await seed_event(ctx.db, "Bad round", close_in=timedelta(minutes=3))
    await ctx.db.execute("""update events set round = '{"asset": "BTC"}'::jsonb where id = $1::uuid""", broken)

    res = (await client.get("/v1/rounds")).json()
    assert [e["id"] for e in res["items"]] == [soon, spcx, late]  # soonest close first, broken one left out
    card = res["items"][0]
    assert card["source"] == "forecast" and card["markets"][0]["minUsd"] == "5000000"
    r = card["round"]
    assert (r["asset"], r["durationMin"]) == ("BTC", 5)
    assert r["up"] == {"marketId": soon_mid, "outcome": "yes", "price": "610000"}
    assert r["down"] == {"marketId": soon_mid, "outcome": "no", "price": "390000"}
    assert [e["id"] for e in (await client.get("/v1/rounds", params={"asset": "btc", "duration": 15})).json()[
        "items"]] == [late]
    assert [e["id"] for e in (await client.get("/v1/rounds", params={"asset": "SPCX"})).json()["items"]] == [spcx]
    assert late_mid

    live = (await client.get("/v1/feed", headers=auth("sam"), params={"tab": "live"})).json()
    assert [i["kind"] for i in live["items"]] == ["round", "round", "round", "hot"]
    assert live["items"][0]["event"]["id"] == soon and live["items"][0]["id"] == f"round:{soon}"
    assert live["items"][3]["event"]["title"] == "Lakers win tonight"
    # Rounds stay out of the Explore lists; ordinary markets carry no round and no minimum.
    listed = (await client.get("/v1/events")).json()["items"]
    assert [e["title"] for e in listed] == ["Lakers win tonight"]
    assert all("round" not in e and "minUsd" not in e["markets"][0] for e in listed)
    assert listed[0]["source"] == "polymarket"
    assert_no_floats([res, live])
    for internal in ("bisonfi", "venueMarketId"):
        assert internal not in json.dumps(res)


# ───────────── realtime ─────────────
async def test_realtime_relay_shapes(client: httpx.AsyncClient, ctx: Ctx, fake_executor: FakeExecutor) -> None:
    sam = await login(client, "sam")
    _, mids = await seed_event(ctx.db, "BTC above $120k")
    oid = await _fill(ctx, client, "sam", mids[0])
    fake_executor.balances[sam] = 75_000_000

    class Sock:
        user_id = sam
        markets: set[str] | None = None

        def __init__(self) -> None:
            self.got: list[dict[str, Any]] = []

        async def send(self, payload: dict[str, Any]) -> bool:
            self.got.append(payload)
            return True

    sock = Sock()
    ctx.hub.add(sock)  # type: ignore[arg-type]
    try:
        channel = f"forefi:user:{sam}"
        await ctx.hub.handle(channel, json.dumps({"type": "order", "order": {"id": oid, "venueId": "jupiter"}}))
        await ctx.hub.handle(channel, json.dumps({"type": "balance", "available": "75000000"}))
        await ctx.hub.handle("forefi:prices", json.dumps(
            {"type": "price", "marketId": mids[0], "yesPrice": 610000, "noPrice": "390000"}))
        await ctx.hub.handle(f"forefi:user:{uuid.uuid4()}", json.dumps({"type": "order", "order": {"id": oid}}))
        await ctx.hub.handle(channel, "not json")
    finally:
        ctx.hub.remove(sock)  # type: ignore[arg-type]
    assert [m["type"] for m in sock.got] == ["order", "balance", "price"]
    order = sock.got[0]["order"]
    assert order["id"] == oid and order["state"] == "filled" and "venueId" not in order
    assert sock.got[1]["balance"]["available"] == "75000000" and "inBets" in sock.got[1]["balance"]
    assert sock.got[2] == {"type": "price", "marketId": mids[0], "yesPrice": "610000", "noPrice": "390000"}
    assert_no_floats(sock.got)


async def test_signed_routes_check_the_owner_and_tell_the_executor_who_asks(
        client: httpx.AsyncClient, ctx: Ctx, fake_executor: FakeExecutor) -> None:
    sam = await login(client, "sam")
    await login(client, "maya")
    _, mids = await seed_event(ctx.db, "BTC above $120k")
    q = (await client.post("/v1/quote", headers=auth("sam"),
                           json={"marketId": mids[0], "outcome": "no", "side": "buy", "usd": "10000000"})).json()
    fake_executor.order_state = "NEEDS_SIGNATURE"
    o = (await client.post("/v1/orders", headers=auth("sam"), json={"quoteId": q["quoteId"],
                                                                   "idempotencyKey": "own-1"})).json()
    to = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"
    fake_executor.balances[sam] = 90_000_000
    intent = (await client.post("/v1/withdraw", headers=auth("sam"), json={"amount": "40000000",
                                                                         "toAddress": to})).json()
    fake_executor.calls.clear()

    # Someone else: 404, and the executor is never reached.
    other = await client.post(f"/v1/orders/{o['id']}/signed", headers=auth("maya"), json={"signed": ["c2ln"]})
    assert other.status_code == 404
    assert (await client.get(f"/v1/orders/{o['id']}", headers=auth("maya"))).status_code == 404
    assert (await client.post(f"/v1/withdraw/{intent['id']}/signed", headers=auth("maya"),
                              json={"signed": "c2ln"})).status_code == 404
    assert (await client.post(f"/v1/orders/{o['id']}/signed", json={"signed": ["c2ln"]})).status_code == 401
    assert fake_executor.calls == []
    assert await ctx.db.fetchval("select state from orders where id = $1::uuid", o["id"]) == "NEEDS_SIGNATURE"

    # The owner: the executor is told who is asking, so it can check again on its side.
    assert (await client.get(f"/v1/orders/{o['id']}", headers=auth("sam"))).status_code == 200
    assert (await client.post(f"/v1/orders/{o['id']}/signed", headers=auth("sam"),
                              json={"signed": ["c2ln"]})).status_code == 200
    assert (await client.post(f"/v1/withdraw/{intent['id']}/signed", headers=auth("sam"),
                              json={"signed": "c2ln"})).status_code == 200
    by_path = {path: body for _, path, body in fake_executor.calls}
    assert by_path[f"/internal/orders/{o['id']}/signed"] == {"signed": ["c2ln"], "userId": sam}
    assert by_path[f"/internal/withdraw/{intent['id']}/signed"] == {"signed": "c2ln", "userId": sam}


async def test_dev_auth_is_refused_in_production(ctx: Ctx) -> None:
    from forefi_api.auth import Authenticator
    from forefi_api.errors import ApiError
    from forefi_api.settings import Settings

    for env in ("production", "prod", "Production", " PROD "):
        settings = Settings(_env_file=None, env=env, forefi_dev_auth="1", privy_app_id="")
        assert settings.is_production and not settings.dev_auth_enabled
        try:
            await Authenticator(settings, ctx.privy).identify("dev:sam")
        except ApiError as exc:
            assert exc.code == "unauthorized"
        else:
            raise AssertionError("dev token accepted in production")


# ───────────── creator earnings payout (docs/DECISIONS.md D5) ─────────────
FOREFI_AUTHORITY = "ForefiAuthority111111111111111111111111111111"


async def _creator_fees(ctx: Ctx, user_id: str, fees: int, authority: str = FOREFI_AUTHORITY) -> None:
    _, (mid,) = await seed_event(ctx.db, f"Crew market {uuid.uuid4().hex[:6]}", venue="pm_amm", creator=user_id)
    await ctx.db.execute(
        """insert into pm_amm_markets (market_id, creator_id, seed_micros, initial_price_bps, resolution_mode,
                                       authority, creator_fees_micros)
           values ($1::uuid, $2::uuid, 1, 5000, 'source', $3, $4)""", mid, user_id, authority, fees)


async def test_creator_withdraw(client: httpx.AsyncClient, ctx: Ctx, fake_executor: FakeExecutor) -> None:
    sam = await login(client, "sam")
    await login(client, "maya")
    me = (await client.get(f"/v1/users/{sam}", headers=auth("sam"))).json()
    assert me["creatorAvailable"] == "0" and me["creatorEarnings"] == "0"
    # Nothing (or under $1) → refused.
    res = await client.post("/v1/me/creator-earnings/withdraw", headers=auth("sam"), json={"idempotencyKey": "w1"})
    assert res.status_code == 422 and res.json() == {"code": "invalid", "message": "Nothing to withdraw yet"}
    await _creator_fees(ctx, sam, 600_000)
    assert (await client.post("/v1/me/creator-earnings/withdraw", headers=auth("sam"),
                              json={"idempotencyKey": "w1"})).status_code == 422
    # Fees of a market where sam's own wallet was the authority already went to sam: not owed.
    wallet = await ctx.db.fetchval("select address from wallets where user_id = $1::uuid", sam)
    await _creator_fees(ctx, sam, 50_000_000, authority=wallet)
    await _creator_fees(ctx, sam, 7_000_000)
    me = (await client.get(f"/v1/users/{sam}", headers=auth("sam"))).json()
    assert me["creatorAvailable"] == "7600000" and me["creatorEarnings"] == "57600000"
    # Someone else's profile never shows it.
    assert "creatorAvailable" not in (await client.get(f"/v1/users/{sam}", headers=auth("maya"))).json()

    res = await client.post("/v1/me/creator-earnings/withdraw", headers=auth("sam"), json={"idempotencyKey": "w2"})
    assert res.status_code == 200, res.text
    out = res.json()
    assert out["amount"] == "7600000" and out["state"] == "sent"
    assert ("POST", f"/internal/creator-payouts/{out['id']}/send", None) in fake_executor.calls
    assert (await client.get(f"/v1/users/{sam}", headers=auth("sam"))).json()["creatorAvailable"] == "0"
    # Same key → same payout, no new row; a new key → nothing left.
    again = (await client.post("/v1/me/creator-earnings/withdraw", headers=auth("sam"),
                               json={"idempotencyKey": "w2"})).json()
    assert again == out
    assert (await client.post("/v1/me/creator-earnings/withdraw", headers=auth("sam"),
                              json={"idempotencyKey": "w3"})).status_code == 422
    assert await ctx.db.fetchval("select count(*) from creator_payouts") == 1
    # New fees accrue → withdrawable again (only the new part).
    await _creator_fees(ctx, sam, 2_000_000)
    assert (await client.post("/v1/me/creator-earnings/withdraw", headers=auth("sam"),
                              json={"idempotencyKey": "w4"})).json()["amount"] == "2000000"


async def test_creator_withdraw_double_tap_race(client: httpx.AsyncClient, ctx: Ctx) -> None:
    import asyncio

    sam = await login(client, "sam")
    await _creator_fees(ctx, sam, 5_000_000)
    results = await asyncio.gather(*[
        client.post("/v1/me/creator-earnings/withdraw", headers=auth("sam"), json={"idempotencyKey": f"tap-{i}"})
        for i in range(6)])
    ok = [r for r in results if r.status_code == 200]
    assert len(ok) == 1 and ok[0].json()["amount"] == "5000000"
    assert all(r.status_code == 422 for r in results if r.status_code != 200)
    assert await ctx.db.fetchval(
        "select coalesce(sum(amount_micros), 0) from creator_payouts where user_id = $1::uuid", sam) == 5_000_000
    # The same key tapped twice at once → one payout.
    await _creator_fees(ctx, sam, 3_000_000)
    same = await asyncio.gather(*[
        client.post("/v1/me/creator-earnings/withdraw", headers=auth("sam"), json={"idempotencyKey": "dup"})
        for _ in range(4)])
    assert {r.status_code for r in same} == {200} and len({r.json()["id"] for r in same}) == 1
    assert await ctx.db.fetchval("select count(*) from creator_payouts where user_id = $1::uuid", sam) == 2


async def test_creator_withdraw_executor_down_or_failed(client: httpx.AsyncClient, ctx: Ctx,
                                                        fake_executor: FakeExecutor) -> None:
    sam = await login(client, "sam")
    await _creator_fees(ctx, sam, 4_000_000)
    # Executor down: the payout is booked (the executor's reconcile loop sends it), not lost or doubled.
    fake_executor.down = True
    res = (await client.post("/v1/me/creator-earnings/withdraw", headers=auth("sam"),
                             json={"idempotencyKey": "d1"})).json()
    assert res["state"] == "requested" and res["amount"] == "4000000"
    assert (await client.get(f"/v1/users/{sam}", headers=auth("sam"))).json()["creatorAvailable"] == "0"
    # A failed payout gives the amount back.
    fake_executor.down = False
    await ctx.db.execute("update creator_payouts set state = 'failed' where id = $1::uuid", res["id"])
    assert (await client.get(f"/v1/users/{sam}", headers=auth("sam"))).json()["creatorAvailable"] == "4000000"
    fake_executor.payout_state = "failed"
    out = (await client.post("/v1/me/creator-earnings/withdraw", headers=auth("sam"),
                             json={"idempotencyKey": "d2"})).json()
    assert out["state"] == "failed"
    assert (await client.get(f"/v1/users/{sam}", headers=auth("sam"))).json()["creatorAvailable"] == "4000000"
    assert (await client.post("/v1/me/creator-earnings/withdraw", headers=auth("sam"),
                              json={"idempotencyKey": " "})).status_code == 422


# ───────────── crew markets in an earlier devnet test collateral ─────────────
OLD_TEST_MINT = "7XtT1AzQCUsAQLftxHWBTSv3ePZHUSrGRbvK1q9D64QK"


async def test_other_collateral_crew_markets_are_hidden(client: httpx.AsyncClient, ctx: Ctx) -> None:
    """Markets made on a devnet TEST mint stay in the DB but leave the app once crew markets use another
    collateral (e.g. back on mUSDC): their money is not in the balance, so a "won · in your balance" would lie."""
    from forefi_api.settings import get_settings

    current = get_settings().pm_amm_collateral_mint
    sam = await login(client, "sam")
    eids: dict[str, str] = {}
    for name, mint in (("old", OLD_TEST_MINT), ("now", current), ("unrecorded", None)):
        eid, (mid,) = await seed_event(ctx.db, f"Solana above $60 {name}?", venue="pm_amm", creator=sam)
        eids[name] = eid
        if mint:
            await ctx.db.execute("update markets set meta = jsonb_build_object('collateralMint', $2::text) "
                                 "where id = $1::uuid", mid, mint)
        await ctx.db.execute(
            """insert into pm_amm_markets (market_id, creator_id, seed_micros, initial_price_bps, resolution_mode,
                                           authority, creator_fees_micros)
               values ($1::uuid, $2::uuid, 1, 5000, 'oracle', $3, 2000000)""", mid, sam, FOREFI_AUTHORITY)
        await seed_position(ctx.db, sam, mid, "yes", 4_000_000, 2_000_000, venue="pm_amm")
        await ctx.db.execute(
            "insert into settlements (user_id, market_id, outcome, shares, cost_micros, payout_micros, won) "
            "values ($1::uuid, $2::uuid, 'no', 1000000, 500000, 1000000, true)", sam, mid)

    shown = {eids["now"], eids["unrecorded"]}
    pf = (await client.get("/v1/me/portfolio", headers=auth("sam"))).json()
    assert {p["eventId"] for p in pf["open"]} == shown
    assert {r["eventId"] for r in pf["settled"]} == shown
    assert pf["winBanner"]["eventId"] in shown
    assert {r["eventId"] for r in pf["made"]} == shown
    wallet = (await client.get("/v1/me/wallet", headers=auth("sam"))).json()
    assert eids["old"] not in {r.get("eventId") for r in wallet["history"]}
    assert (await client.get(f"/v1/events/{eids['old']}", headers=auth("sam"))).status_code == 404
    assert (await client.get(f"/v1/events/{eids['now']}", headers=auth("sam"))).status_code == 200
    # Creator fees earned in the old collateral are not dollars Forefi holds.
    me = (await client.get(f"/v1/users/{sam}", headers=auth("sam"))).json()
    assert {r.get("eventId") for r in me["activity"]} == shown
    assert {r["eventId"] for r in me["made"]} == shown
    assert me["creatorEarnings"] == "4000000" and me["creatorAvailable"] == "4000000"
