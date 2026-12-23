"""NYC Taxi Medallion Mini-Lakehouse: raw Parquet -> bronze -> silver -> gold Delta tables.

Runs on one machine with PySpark and Delta Lake. Exports the gold tables as small JSON
files for the portfolio page and writes the real row counts into README.md.
"""
import argparse
import json
import re
from datetime import date
from pathlib import Path

from delta import configure_spark_with_delta_pip
from pyspark.sql import SparkSession
from pyspark.sql import functions as F

from download import DEFAULT_MONTH

HERE = Path(__file__).resolve().parent
DATA_DIR = HERE / "data"
LAKE_DIR = HERE / "lakehouse"
EXPORT_DIR = HERE.parents[1] / "assets" / "data" / "nyc-taxi"
README = HERE / "README.md"
TABLE_FORMAT = "delta"
MAX_TRIP_SECONDS = 6 * 60 * 60

# Checked in order: a row is counted once, under the first rule it breaks.
DROP_REASONS = [
    "Missing pickup or dropoff time",
    "Negative fare",
    "Negative distance",
    "Pickup outside the chosen month",
    "Dropoff before pickup",
    "Trip longer than 6 hours",
]

PAYMENT_TYPES = {
    0: "Flex Fare", 1: "Credit card", 2: "Cash", 3: "No charge",
    4: "Dispute", 5: "Unknown", 6: "Voided trip",
}


def build_spark():
    builder = (
        SparkSession.builder.appName("nyc-taxi-medallion")
        .master("local[*]")
        .config("spark.driver.memory", "4g")
        .config("spark.sql.shuffle.partitions", "8")
        .config("spark.sql.session.timeZone", "UTC")  # keep New York wall-clock times as recorded
        .config("spark.ui.enabled", "false")
        .config("spark.sql.extensions", "io.delta.sql.DeltaSparkSessionExtension")
        .config("spark.sql.catalog.spark_catalog", "org.apache.spark.sql.delta.catalog.DeltaCatalog")
    )
    return configure_spark_with_delta_pip(builder).getOrCreate()


def save(df, name):
    """Overwrite a table and return it re-read from disk."""
    path = str(LAKE_DIR / name)
    (df.write.format(TABLE_FORMAT).mode("overwrite")
       .option("overwriteSchema", "true").save(path))
    return df.sparkSession.read.format(TABLE_FORMAT).load(path)


def with_lineage(df):
    return (df.withColumn("source_file", F.col("_metadata.file_name"))
              .withColumn("ingest_ts", F.current_timestamp()))


def build_bronze(spark, month):
    trips = spark.read.parquet(str(DATA_DIR / f"yellow_tripdata_{month}.parquet"))
    zones = spark.read.option("header", True).csv(str(DATA_DIR / "taxi_zone_lookup.csv"))
    return save(with_lineage(trips), "bronze/trips"), save(with_lineage(zones), "bronze/zones")


def tag_drop_reason(trips, month):
    year, month_number = map(int, month.split("-"))
    start = date(year, month_number, 1)
    end = date(year + month_number // 12, month_number % 12 + 1, 1)
    pickup, dropoff = F.col("pickup_ts"), F.col("dropoff_ts")
    seconds = F.unix_timestamp(dropoff) - F.unix_timestamp(pickup)
    broken = [
        pickup.isNull() | dropoff.isNull(),
        F.col("fare_amount") < 0,
        F.col("trip_distance") < 0,
        (pickup < F.lit(start)) | (pickup >= F.lit(end)),
        seconds < 0,
        seconds > MAX_TRIP_SECONDS,
    ]
    reason = F.lit(None).cast("string")
    for condition, label in reversed(list(zip(broken, DROP_REASONS))):
        reason = F.when(condition, F.lit(label)).otherwise(reason)
    return (trips.withColumn("trip_minutes", F.round(seconds / 60, 2))
                 .withColumn("drop_reason", reason))


def build_silver(bronze_trips, bronze_zones, month):
    typed = bronze_trips.select(
        F.col("tpep_pickup_datetime").cast("timestamp").alias("pickup_ts"),
        F.col("tpep_dropoff_datetime").cast("timestamp").alias("dropoff_ts"),
        F.col("PULocationID").cast("int").alias("pickup_zone_id"),
        F.col("DOLocationID").cast("int").alias("dropoff_zone_id"),
        F.col("payment_type").cast("int").alias("payment_type"),
        F.col("trip_distance").cast("double").alias("trip_distance"),
        F.col("fare_amount").cast("decimal(10,2)").alias("fare_amount"),
        F.col("tip_amount").cast("decimal(10,2)").alias("tip_amount"),
        F.col("total_amount").cast("decimal(10,2)").alias("total_amount"),
        "source_file",
        "ingest_ts",
    )
    tagged = tag_drop_reason(typed, month)
    dropped = {r["drop_reason"]: r["count"] for r in
               tagged.where("drop_reason IS NOT NULL").groupBy("drop_reason").count().collect()}

    def zone_columns(side):
        return F.broadcast(bronze_zones.select(
            F.col("LocationID").cast("int").alias(f"{side}_zone_id"),
            F.col("Zone").alias(f"{side}_zone"),
            F.col("Borough").alias(f"{side}_borough"),
        ))

    silver = (tagged.where("drop_reason IS NULL").drop("drop_reason")
              .join(zone_columns("pickup"), "pickup_zone_id", "left")
              .join(zone_columns("dropoff"), "dropoff_zone_id", "left"))
    return save(silver, "silver/trips"), {label: dropped.get(label, 0) for label in DROP_REASONS}


def build_gold(silver):
    trips = F.count(F.lit(1)).alias("trips")
    payment_label = F.create_map(*[F.lit(v) for pair in PAYMENT_TYPES.items() for v in pair])
    tables = {
        "trips_by_hour": silver.groupBy(F.hour("pickup_ts").alias("hour"))
            .agg(trips, F.round(F.avg("fare_amount"), 2).cast("double").alias("avg_fare"))
            .orderBy("hour"),
        "trips_by_day": silver.groupBy(F.dayofmonth("pickup_ts").alias("day"))
            .agg(trips).orderBy("day"),
        "top_pickup_zones": silver.groupBy("pickup_zone_id", "pickup_zone", "pickup_borough")
            .agg(trips).orderBy(F.desc("trips"), "pickup_zone_id").limit(15),
        # Total tips / total fares, so tiny fares with large tips don't distort the average.
        "tips_by_payment_type": silver.groupBy("payment_type")
            .agg(trips, F.round(F.try_divide(F.sum("tip_amount") * 100, F.sum("fare_amount")), 2)
                 .cast("double").alias("avg_tip_pct"))
            .withColumn("payment_label", F.coalesce(payment_label[F.col("payment_type")], F.lit("Other")))
            .orderBy(F.desc("trips")),
    }
    order = {"trips_by_hour": ["hour"], "trips_by_day": ["day"],
             "top_pickup_zones": [F.desc("trips"), "pickup_zone_id"],
             "tips_by_payment_type": [F.desc("trips")]}
    return {name: [r.asDict() for r in save(df, f"gold/{name}").orderBy(*order[name]).collect()]
            for name, df in tables.items()}


def export(gold, summary):
    EXPORT_DIR.mkdir(parents=True, exist_ok=True)
    for name, content in {**gold, "summary": summary}.items():
        target = EXPORT_DIR / f"{name}.json"
        target.write_text(json.dumps(content, indent=1) + "\n", encoding="utf-8")
        assert target.stat().st_size < 50_000, f"{target.name} is over 50 KB"


def update_readme(summary):
    lines = [f"Yellow Taxi trips for **{summary['month']}**:", "", "| Step | Rows |", "|---|---:|",
             f"| Bronze | {summary['bronze_rows']:,} |", f"| Silver | {summary['silver_rows']:,} |",
             f"| Dropped by silver | {summary['dropped_rows']:,} |"]
    lines += [f"| Gold: `{name}` | {rows:,} |" for name, rows in summary["gold_rows"].items()]
    lines += ["", "| Why silver dropped rows | Rows |", "|---|---:|"]
    lines += [f"| {reason} | {rows:,} |" for reason, rows in summary["drop_reasons"].items()]
    block = "<!-- counts:start -->\n" + "\n".join(lines) + "\n<!-- counts:end -->"
    text = README.read_text(encoding="utf-8")
    README.write_text(re.sub(r"<!-- counts:start -->.*?<!-- counts:end -->", lambda _: block, text,
                             flags=re.S), encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description="Build the NYC taxi medallion tables")
    parser.add_argument("--month", default=DEFAULT_MONTH, help="YYYY-MM (default: %(default)s)")
    month = parser.parse_args().month

    spark = build_spark()
    spark.sparkContext.setLogLevel("ERROR")
    try:
        bronze_trips, bronze_zones = build_bronze(spark, month)
        silver, drop_reasons = build_silver(bronze_trips, bronze_zones, month)
        gold = build_gold(silver)
        summary = {
            "month": month,
            "bronze_rows": bronze_trips.count(),
            "silver_rows": silver.count(),
            "dropped_rows": sum(drop_reasons.values()),
            "gold_rows": {name: len(rows) for name, rows in gold.items()},
            "drop_reasons": drop_reasons,
        }
    finally:
        spark.stop()

    # Every bronze row must be in silver or have a drop reason, and gold must add up to silver.
    assert summary["bronze_rows"] == summary["silver_rows"] + summary["dropped_rows"]
    for name in ("trips_by_hour", "trips_by_day", "tips_by_payment_type"):
        assert sum(r["trips"] for r in gold[name]) == summary["silver_rows"], name

    export(gold, summary)
    update_readme(summary)

    print(f"\nBronze: {summary['bronze_rows']:>12,} rows")
    print(f"Silver: {summary['silver_rows']:>12,} rows ({summary['dropped_rows']:,} dropped)")
    for reason, rows in drop_reasons.items():
        print(f"  - {reason}: {rows:,}")
    for name, rows in summary["gold_rows"].items():
        print(f"Gold:   {rows:>12,} rows  {name}")
    print(f"\nExported JSON to {EXPORT_DIR}")


if __name__ == "__main__":
    main()
