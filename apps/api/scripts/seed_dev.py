"""Optional local helper: a handful of CLEARLY FAKE dev users + follows for UI work.

    uv run python scripts/seed_dev.py

- Refuses to run when ENV=production.
- Never inserts markets, prices or trades: those come only from the indexer.
- Idempotent. The users sign in with `Bearer dev:<handle>` (needs FOREFI_DEV_AUTH=1).
"""

from __future__ import annotations

import asyncio
import sys

import asyncpg

from forefi_api.mapping import AVATAR_PALETTE
from forefi_api.settings import get_settings

FAKE_HANDLES = ("dev_fake_ana", "dev_fake_bo", "dev_fake_cy", "dev_fake_dee", "dev_fake_eli")


async def main() -> int:
    settings = get_settings()
    if settings.is_production:
        print("refusing to seed: ENV=production", file=sys.stderr)
        return 1
    conn = await asyncpg.connect(settings.database_url)
    try:
        ids: list[str] = []
        for i, handle in enumerate(FAKE_HANDLES):
            row = await conn.fetchrow(
                """insert into users (privy_id, handle, display_name, avatar_color, bio)
                   values ($1, $2, $3, $4, 'Fake dev account — not a real person')
                   on conflict (privy_id) do update set display_name = excluded.display_name
                   returning id""",
                f"dev:{handle}", handle, f"[FAKE] {handle}", AVATAR_PALETTE[i % len(AVATAR_PALETTE)],
            )
            ids.append(str(row["id"]))
        for a in ids:
            for b in ids:
                if a != b:
                    await conn.execute(
                        "insert into follows (follower_id, followee_id) values ($1::uuid, $2::uuid) "
                        "on conflict do nothing", a, b)
        print(f"seeded {len(ids)} fake dev users: {', '.join(FAKE_HANDLES)}")
        return 0
    finally:
        await conn.close()


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
