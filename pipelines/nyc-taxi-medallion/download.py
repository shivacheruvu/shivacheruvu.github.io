"""Download one month of NYC Yellow Taxi trips plus the taxi zone lookup (public TLC data)."""
import argparse
import shutil
import urllib.request
from pathlib import Path

BASE_URL = "https://d37ci6vzurychx.cloudfront.net"
DATA_DIR = Path(__file__).resolve().parent / "data"
DEFAULT_MONTH = "2026-10"


def fetch(url, target):
    if target.exists():
        print(f"Already downloaded: {target.name}")
        return
    print(f"Downloading {url}")
    partial = target.with_name(target.name + ".part")
    request = urllib.request.Request(url, headers={"User-Agent": "nyc-taxi-medallion"})
    with urllib.request.urlopen(request, timeout=120) as response, open(partial, "wb") as out:
        shutil.copyfileobj(response, out)
    partial.rename(target)
    print(f"Saved {target.name} ({target.stat().st_size / 1e6:.1f} MB)")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--month", default=DEFAULT_MONTH, help="YYYY-MM (default: %(default)s)")
    month = parser.parse_args().month

    DATA_DIR.mkdir(exist_ok=True)
    trips = f"yellow_tripdata_{month}.parquet"
    fetch(f"{BASE_URL}/trip-data/{trips}", DATA_DIR / trips)
    fetch(f"{BASE_URL}/misc/taxi_zone_lookup.csv", DATA_DIR / "taxi_zone_lookup.csv")
