"""Pure mapping / math — no database."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest
from pydantic import ValidationError

from forefi_api import mapping
from forefi_api import schemas as s
from forefi_api.auth import parse_privy_user
from forefi_api.errors import ApiError
from forefi_api.services.feed import blurb
from forefi_api.services.users import handle_base


def _m(id_: str, yes: int | None, status: str = "open", result: str | None = None) -> dict[str, object]:
    return {"id": id_, "status": status, "result": result, "yes_price_micros": yes, "yes_bid_micros": None}


def test_chance_binary_and_multi_normalised() -> None:
    assert mapping.chances([_m("a", 584_000)], False) == {"a": 58}
    # Raw answers add to 120¢; shown chances must add to ~100.
    multi = mapping.chances([_m("a", 600_000), _m("b", 400_000), _m("c", 200_000)], True)
    assert multi == {"a": 50, "b": 33, "c": 17}
    assert sum(multi.values()) == 100
    done = mapping.chances([_m("a", 990_000, "resolved", "yes"), _m("b", 10_000, "resolved", "no")], True)
    assert done == {"a": 100, "b": 0}
    assert mapping.chances([_m("a", None), _m("b", None)], True) == {"a": 0, "b": 0}
    # Not one-winner answers (a date ladder adding up to 32¢): keep the real, tradable odds.
    ladder = mapping.chances([_m("a", 170_000), _m("b", 120_000), _m("c", 34_000)], True)
    assert ladder == {"a": 17, "b": 12, "c": 3}


def test_integer_helpers() -> None:
    assert mapping.div_round(5, 2) == 3 and mapping.div_round(-5, 2) == -3 and mapping.div_round(1, 0) == 0
    assert mapping.fmt_usd(12_500_000) == "$12.50" and mapping.fmt_usd(5_000_000) == "$5"
    assert mapping.fmt_usd(-1_234_560_000) == "-$1,234.56"
    assert mapping.fmt_shares(43_100_000) == "43" and mapping.fmt_shares(500_000) == "0.5"
    assert mapping.usd_decimal(25_000_000) == "25" and mapping.usd_decimal(12_500_000) == "12.5"
    assert mapping.cents(584_000) == 58


@pytest.mark.parametrize(
    ("db_state", "client_state", "step_states"),
    [
        ("ACCEPTED", "placing", ["done", "active", "todo"]),
        ("PLACING", "placing", ["done", "active", "todo"]),
        ("NEEDS_SIGNATURE", "needs_signature", ["done", "active", "todo"]),
        ("FILLED", "filled", ["done", "done", "done"]),
        ("RECONCILED", "filled", ["done", "done", "done"]),
        ("PARTIAL", "partial", ["done", "done", "done"]),
        ("FAILED", "failed", ["done", "todo", "todo"]),
        ("REFUNDING", "failed", ["done", "todo", "todo"]),
        ("REFUNDED", "refunded", ["done", "todo", "todo"]),
    ],
)
def test_order_state_and_steps(db_state: str, client_state: str, step_states: list[str]) -> None:
    state = mapping.order_state(db_state)
    assert state == client_state
    steps = mapping.order_steps(side="buy", state=state, usd=25_000_000, shares_est=43_103_448,
                                shares_filled=43_000_000 if client_state in ("filled", "partial") else 0,
                                usd_filled=0, avg_price=580_000)
    assert [x.label for x in steps] == ["Best price found · 58¢", "Placing your bet", "43 shares in your portfolio"]
    assert [x.state for x in steps] == step_states


def test_sell_steps_and_error_mapping() -> None:
    steps = mapping.order_steps(side="sell", state="filled", usd=24_000_000, shares_est=40_000_000,
                                shares_filled=40_000_000, usd_filled=24_500_000, avg_price=None)
    assert [x.label for x in steps] == ["Best price found · 60¢", "Selling your shares",
                                        "$24.50 added to your balance"]
    err = mapping.order_error('{"code":"price_moved","message":"Price moved to 66¢","newPrice":"660000",'
                              '"newQuoteId":"q2"}')
    assert err is not None and err.code == "price_moved" and err.new_price == 660_000 and err.new_quote_id == "q2"
    # Free text from a worker may name internals: it is replaced, never forwarded.
    hidden = mapping.order_error("jupiter tx 5igABC failed: blockhash not found")
    assert hidden is not None and hidden.code == "unavailable" and "jupiter" not in hidden.message
    assert mapping.order_error(None) is None


def test_api_error_status_map() -> None:
    cases = {"insufficient_balance": 402, "price_moved": 409, "quote_expired": 409, "region_blocked": 451,
             "invalid": 422, "not_found": 404, "unavailable": 503}
    for code, status in cases.items():
        assert ApiError.from_body({"code": code, "message": "x"}).status == status
    e = ApiError.from_body({"code": "insufficient_balance", "message": "Need $12 more", "need": 12_000_000,
                            "secret": "nope"})
    assert e.body() == {"code": "insufficient_balance", "message": "Need $12 more", "need": "12000000"}
    assert ApiError.from_body("<html>", http_status=502).code == "unavailable"


def test_money_type_rejects_floats_and_serialises_as_string() -> None:
    q = s.QuoteReq.model_validate({"marketId": "m", "outcome": "yes", "side": "buy", "usd": "25000000"})
    assert q.usd == 25_000_000
    for bad in (25.5, "25.5", "1e6", True, "abc"):
        with pytest.raises(ValidationError):
            s.QuoteReq.model_validate({"marketId": "m", "outcome": "yes", "side": "buy", "usd": bad})
    out = s.Balance(available=1, in_bets=2, in_progress=s.InProgress(count=0, amount=0)).model_dump(
        mode="json", by_alias=True)
    assert out == {"available": "1", "inBets": "2", "inProgress": {"count": 0, "amount": "0"}}


def test_null_handling_follows_the_ts_types() -> None:
    m = s.MarketLite(id="m", title="t", chance=1, change24h=0, status="open").model_dump(mode="json", by_alias=True)
    assert m["yesPrice"] is None and m["noPrice"] is None  # `PriceStr | null`: always present
    assert "color" not in m and "result" not in m  # `color?: string`: omitted


def test_crew_phase() -> None:
    now = datetime.now(UTC)
    base = dict(market_status="open", pm_outcome=None, proposed=None, open_disputes=0, now=now)
    assert mapping.crew_phase(**{**base, "trading_stops": now + timedelta(hours=1)}) == "trading"  # type: ignore[arg-type]
    assert mapping.crew_phase(**{**base, "trading_stops": now - timedelta(hours=1)}) == "awaiting_result"  # type: ignore[arg-type]
    past = {**base, "trading_stops": now - timedelta(hours=1)}
    assert mapping.crew_phase(**{**past, "proposed": "yes"}) == "proposed"  # type: ignore[arg-type]
    assert mapping.crew_phase(**{**past, "proposed": "yes", "open_disputes": 1}) == "disputed"  # type: ignore[arg-type]
    assert mapping.crew_phase(**{**past, "pm_outcome": "no"}) == "resolved"  # type: ignore[arg-type]


def test_handles_blurbs_and_privy_user() -> None:
    assert handle_base("Sam.Smith+x@mail.com", None) == "sam_smith_x"
    assert handle_base(None, "Mai Anh") == "mai_anh" and handle_base(None, None) == "fox"
    assert blurb("user", "economy", 71, 29) == "Macro · 71% wins"
    assert blurb("tracked", None, 62, 38) == "Tracked wallet · 62% wins"
    p = parse_privy_user({"linked_accounts": [
        {"type": "email", "address": "sam@example.com"},
        {"type": "wallet", "chain_type": "ethereum", "wallet_client_type": "privy", "address": "0xabc"},
        {"type": "wallet", "chain_type": "solana", "wallet_client_type": "privy", "address": "So1", "id": "w1"},
    ]})
    assert (p.wallet_address, p.wallet_id, p.email) == ("So1", "w1", "sam@example.com")


def test_access_tokens_in_urls_never_reach_the_logs() -> None:
    import io
    import logging

    from forefi_api.main import install_log_redaction

    install_log_redaction()
    install_log_redaction()  # idempotent
    token = "eyJhbGciOiJFUzI1NiJ9.c2VjcmV0.c2ln"
    for name, msg, args in (
        ("uvicorn.error", '%s - "WebSocket %s" [accepted]', ("127.0.0.1:5", f"/v1/ws?token={token}")),
        ("uvicorn.access", '%s - "%s %s HTTP/%s" %d',
         ("127.0.0.1:5", "GET", f"/v1/ws?x=1&token={token}&y=2", "1.1", 403)),
        ("uvicorn.error", f"connection open /v1/ws?access_token={token}", ()),
    ):
        logger = logging.getLogger(name)
        assert len([f for f in logger.filters if type(f).__name__ == "RedactTokens"]) == 1
        buf = io.StringIO()
        handler = logging.StreamHandler(buf)
        logger.addHandler(handler)
        level = logger.level
        logger.setLevel(logging.INFO)
        try:
            logger.info(msg, *args)
        finally:
            logger.removeHandler(handler)
            logger.setLevel(level)
        out = buf.getvalue()
        assert token not in out and "[redacted]" in out, out
