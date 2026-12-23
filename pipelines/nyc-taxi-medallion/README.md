# NYC Taxi Medallion Mini-Lakehouse

A local PySpark + Delta Lake pipeline that takes one month of public NYC Yellow Taxi trips through bronze, silver and gold layers, then exports four small gold tables for the [project page](https://shivacheruvu.github.io/projects/nyc-taxi-medallion.html). It needs no cloud account and no API keys.

```text
TLC Parquet + zone CSV
        |
        v
  BRONZE   raw rows as delivered, plus source_file and ingest_ts
        |
        v
  SILVER   typed columns, bad rows removed, pickup and dropoff zones joined
        |
        v
  GOLD     trips_by_hour | trips_by_day | top_pickup_zones | tips_by_payment_type
        |
        v
  JSON     assets/data/nyc-taxi/  ->  charts on the project page
```

## Run it

You need Python 3.10 to 3.13 and Java 17 or 21. From this folder:

```bash
pip install -r requirements.txt
python download.py
python pipeline.py
```

The first run also downloads the Delta Lake jars. To use another month, pass `--month YYYY-MM` to both scripts.

## Results from my run

These numbers are written by `pipeline.py`.

<!-- counts:start -->
Yellow Taxi trips for **2026-10**:

| Step | Rows |
|---|---:|
| Bronze | 4,366,094 |
| Silver | 4,349,560 |
| Dropped by silver | 16,534 |
| Gold: `trips_by_hour` | 24 |
| Gold: `trips_by_day` | 31 |
| Gold: `top_pickup_zones` | 15 |
| Gold: `tips_by_payment_type` | 6 |

| Why silver dropped rows | Rows |
|---|---:|
| Missing pickup or dropoff time | 0 |
| Negative fare | 15,804 |
| Negative distance | 0 |
| Pickup outside the chosen month | 35 |
| Dropoff before pickup | 0 |
| Trip longer than 6 hours | 695 |
<!-- counts:end -->

## Data-quality rules

Each dropped row is counted once, under the first rule it breaks, in the order shown above. The pipeline stops if bronze rows don't equal silver plus dropped rows.

- **Dropoff before pickup** is removed along with trips over 6 hours, because both durations are impossible or implausible.
- **Tip %** is total tips divided by total fares for each payment type. TLC's tip field leaves out cash tips, so cash shows close to 0%.

## Data source

[TLC Trip Record Data](https://www.nyc.gov/site/tlc/about/tlc-trip-record-data.page), NYC Taxi and Limousine Commission. Raw data and Delta tables are ignored by git.
