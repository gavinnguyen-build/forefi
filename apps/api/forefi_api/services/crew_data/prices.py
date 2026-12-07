"""Curated Pyth price feeds for crew markets (docs/venues/pyth.md).

Feed ids were read from `GET https://hermes.pyth.network/v2/price_feeds?query=<SYM>&asset_type=<type>` on 2026-12-07
(fixtures: apps/api/tests/fixtures/pyth/). That metadata endpoint answers without a key and carries the trading
`schedule` ("America/New_York;<Mon>,…,<Sun>;MMDD/<hours>,…"), which we use to refuse a read time outside market
hours: Hermes would have no price within 60 s of it and the market could only expire.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from ... import schemas as s
from .http import DataHttp

ANY_TIME = "Any time"


@dataclass(frozen=True)
class Feed:
    symbol: str  # what we store in settledBy.symbol
    feed_id: str
    name: str
    group: str  # crypto | stocks | metals | fx
    pyth_symbol: str
    asset_type: str  # Hermes asset_type filter
    unit: str
    hours: str


_NY = "Mon–Fri 9:30–16:00 New York"
_FX = "Sun 17:00 – Fri 17:00 New York"
_METAL = "Sun 18:00 – Fri 17:00 New York"

FEEDS: tuple[Feed, ...] = (
    Feed("BTC", "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43", "Bitcoin", "crypto", "Crypto.BTC/USD", "crypto", "$", ANY_TIME),
    Feed("ETH", "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace", "Ether", "crypto", "Crypto.ETH/USD", "crypto", "$", ANY_TIME),
    Feed("SOL", "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d", "Solana", "crypto", "Crypto.SOL/USD", "crypto", "$", ANY_TIME),
    Feed("XRP", "ec5d399846a9209f3fe5881d70aae9268c94339ff9817e8d18ff19fa05eea1c8", "XRP", "crypto", "Crypto.XRP/USD", "crypto", "$", ANY_TIME),
    Feed("DOGE", "dcef50dd0a4cd2dcc17e45df1676dcb336a11a61c69df7a0299b0150c672d25c", "Dogecoin", "crypto", "Crypto.DOGE/USD", "crypto", "$", ANY_TIME),
    Feed("BNB", "2f95862b045670cd22bee3114c39763a4a08beeb663b145d283c31d7d1101c4f", "BNB", "crypto", "Crypto.BNB/USD", "crypto", "$", ANY_TIME),
    Feed("AAPL", "49f6b65cb1de6b10eaf75e7c03ca029c306d0357e91b5311b175084a5ad55688", "Apple", "stocks", "Equity.US.AAPL/USD", "equity", "$", _NY),
    Feed("TSLA", "16dad506d7db8da01c87581c87ca897a012a153557d4d578c3b9c9e1bc0632f1", "Tesla", "stocks", "Equity.US.TSLA/USD", "equity", "$", _NY),
    Feed("NVDA", "b1073854ed24cbc755dc527418f52b7d271f6cc967bbf8d8129112b18860a593", "Nvidia", "stocks", "Equity.US.NVDA/USD", "equity", "$", _NY),
    Feed("MSFT", "d0ca23c1cc005e004ccf1db5bf76aeb6a49218f43dac3d4b275e92de12ded4d1", "Microsoft", "stocks", "Equity.US.MSFT/USD", "equity", "$", _NY),
    Feed("AMZN", "b5d0e0fa58a1f8b81498ae670ce93c872d14434b72c364885d4fa1b257cbb07a", "Amazon", "stocks", "Equity.US.AMZN/USD", "equity", "$", _NY),
    Feed("GOOGL", "5a48c03e9b9cb337801073ed9d166817473697efff0d138874e0f6a33d6d5aa6", "Alphabet", "stocks", "Equity.US.GOOGL/USD", "equity", "$", _NY),
    Feed("META", "78a3e3b8e676a8f73c439f5d749737034b139bbbe899ba5775216fba596607fe", "Meta", "stocks", "Equity.US.META/USD", "equity", "$", _NY),
    Feed("SPY", "19e09bb805456ada3979a7d1cbb4b6d63babc3a0f8e8a9509f68afa5c4c11cd5", "S&P 500 (SPY)", "stocks", "Equity.US.SPY/USD", "equity", "$", _NY),
    Feed("QQQ", "9695e2b96ea7b3859da9ed25b7a46a920a776e2fdae19a7bcfdf2b219230452d", "Nasdaq 100 (QQQ)", "stocks", "Equity.US.QQQ/USD", "equity", "$", _NY),
    Feed("XAU", "765d2ba906dbc32ca17cc11f5310a89e9ee1f6420508c63861f2f8ba4ee34bb2", "Gold (ounce)", "metals", "Metal.XAU/USD", "metal", "$", _METAL),
    Feed("XAG", "f2fb02c32b055c805e7238d628e5e9dadef274376114eb1f012337cabe93871e", "Silver (ounce)", "metals", "Metal.XAG/USD", "metal", "$", _METAL),
    Feed("EUR/USD", "a995d00bb36a63cef7fd2c287dc105fc8f3d93779f062f09551b0af3e81ec30b", "Euro in dollars", "fx", "FX.EUR/USD", "fx", "$", _FX),
    Feed("GBP/USD", "84c2dde9633d93d1bcad84e7dc41c9d56578b7ec52fabedc1f335d673df0a7c1", "Pound in dollars", "fx", "FX.GBP/USD", "fx", "$", _FX),
    Feed("USD/JPY", "ef2c98c804ba503c6a707e38be4dfbb16683775f195b091252bf24693042fd52", "Dollar in yen", "fx", "FX.USD/JPY", "fx", "¥", _FX),
)
BY_SYMBOL = {f.symbol: f for f in FEEDS}
# Feeds whose Pyth price account on Solana devnet is kept fresh (measured 2026-12-07; services/keepers/src/pyth-onchain.ts).
DEVNET_ONCHAIN = ("SOL", "BTC", "ETH")


def find(symbol: str, *, devnet_onchain: bool = False) -> Feed | None:
    sym = symbol.strip().upper()
    f = BY_SYMBOL.get(sym) or BY_SYMBOL.get(sym.removesuffix("/USD"))
    return None if f is None or (devnet_onchain and f.symbol not in DEVNET_ONCHAIN) else f


def choice(f: Feed) -> s.PriceChoice:
    return s.PriceChoice(symbol=f.symbol, feed_id=f.feed_id, name=f.name, group=f.group,
                         unit=f.unit, hours=f.hours)


def search(q: str, *, devnet_onchain: bool = False) -> list[s.PriceChoice]:
    t = q.strip().lower()
    feeds = [f for f in FEEDS if f.symbol in DEVNET_ONCHAIN] if devnet_onchain else list(FEEDS)
    hits = [f for f in feeds if not t or t in f.symbol.lower() or t in f.name.lower() or t in f.group]
    return [choice(f) for f in hits]


# ───────────── market hours ─────────────
def _ranges(spec: str) -> list[tuple[int, int]] | None:
    """'O' → whole day, 'C' → closed, '0930-1600&1800-2400' → minute ranges. None = unreadable."""
    if spec == "O":
        return [(0, 24 * 60)]
    if spec == "C":
        return []
    out = []
    for part in spec.split("&"):
        a, _, b = part.partition("-")
        if len(a) != 4 or len(b) != 4 or not (a + b).isdigit():
            return None
        out.append((int(a[:2]) * 60 + int(a[2:]), int(b[:2]) * 60 + int(b[2:])))
    return out


def is_open(schedule: str, t: datetime, margin: timedelta = timedelta(minutes=2)) -> bool | None:
    """Whether the feed trades at `t` and `margin` either side, per Pyth's schedule string. None = unreadable."""
    try:
        tz_name, days, *rest = schedule.split(";")
        tz = ZoneInfo(tz_name)
    except (ValueError, KeyError):
        return None
    week = days.split(",")
    if len(week) != 7:
        return None
    holidays: dict[str, str] = {}
    for item in (rest[0].split(",") if rest and rest[0] else []):
        md, _, spec = item.partition("/")
        holidays[md] = spec

    def open_at(x: datetime) -> bool | None:
        local = x.astimezone(tz)
        spec = holidays.get(local.strftime("%m%d"), week[local.weekday()])
        ranges = _ranges(spec)
        if ranges is None:
            return None
        m = local.hour * 60 + local.minute
        return any(a <= m < b for a, b in ranges)

    checks = [open_at(t - margin), open_at(t), open_at(t + margin)]
    if any(c is None for c in checks):
        return None
    return all(checks)


def _query(f: Feed) -> str:
    pair = f.pyth_symbol.split(".")[-1].split("/")
    return next((p for p in pair if p != "USD"), pair[0])


async def schedule_for(http: DataHttp, base_url: str, f: Feed) -> str | None:
    if f.hours == ANY_TIME:
        return None
    body = await http.get_json("pyth", f"{base_url.rstrip('/')}/v2/price_feeds",
                               {"query": _query(f), "asset_type": f.asset_type},
                               ttl=6 * 3600)
    for x in body if isinstance(body, list) else []:
        attrs = x.get("attributes") or {}
        if attrs.get("symbol") == f.pyth_symbol and str(x.get("id", "")).removeprefix("0x") == f.feed_id:
            sched = attrs.get("schedule")
            return sched if isinstance(sched, str) else None
    return None
