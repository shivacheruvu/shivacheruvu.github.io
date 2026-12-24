"""Write assets/data/sample_orders.csv: 200 made-up orders for Schema-to-DDL Studio.

Every value is random and every email uses the reserved example.com domain.
The seed is fixed, so running this again writes the same file.

Usage: python3 scripts/make_sample_orders.py
"""

import csv
import random
from datetime import datetime, timedelta
from pathlib import Path

ROWS = 200
SEED = 12
START = datetime(2026, 1, 5, 8, 0, 0)
REGIONS = ["Northeast", "Midwest", "South", "West"]
OUT = Path(__file__).resolve().parent.parent / "assets" / "data" / "sample_orders.csv"


def make_rows(rng):
    order_ts = START
    for n in range(ROWS):
        order_ts += timedelta(seconds=rng.randint(600, 40_000))
        # About 1 in 10 orders hasn't shipped yet, so ship_date has some nulls.
        shipped = rng.random() >= 0.1
        ship_date = (order_ts + timedelta(days=rng.randint(1, 6))).date().isoformat() if shipped else ""
        qty = rng.randint(1, 12)
        unit_cents = rng.randint(299, 8999)
        yield {
            "order_id": f"ORD-{10001 + n}",
            "customer_email": f"customer{rng.randint(1, 140):03d}@example.com",
            "order_ts": order_ts.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "ship_date": ship_date,
            "amount_usd": f"{qty * unit_cents / 100:.2f}",
            "qty": qty,
            "is_gift": "true" if rng.random() < 0.15 else "false",
            "region": rng.choice(REGIONS),
        }


def main():
    rows = list(make_rows(random.Random(SEED)))
    OUT.parent.mkdir(parents=True, exist_ok=True)
    with OUT.open("w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(f, fieldnames=rows[0].keys(), lineterminator="\n")
        writer.writeheader()
        writer.writerows(rows)
    print(f"Wrote {len(rows)} rows to {OUT}")


if __name__ == "__main__":
    main()
