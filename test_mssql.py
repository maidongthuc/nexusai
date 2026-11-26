"""Quick look inside a SQL Server database: every table, its row count, columns and first rows.

Run (the password is asked with a hidden prompt, or read from MSSQL_PASSWORD):
    uv run --with pymssql test_mssql.py                 # all tables, 5 rows each
    uv run --with pymssql test_mssql.py --rows 20       # 20 rows per table
    uv run --with pymssql test_mssql.py --table Knife   # only tables whose name contains "Knife"
"""

import argparse
import getpass
import os

import pymssql

parser = argparse.ArgumentParser()
parser.add_argument("--host", default="192.168.8.127")
parser.add_argument("--port", type=int, default=1433)
parser.add_argument("--database", default="KnifeCNCSystem")
parser.add_argument("--user", default="sa")
parser.add_argument("--rows", type=int, default=5, help="rows to show per table")
parser.add_argument("--table", default="", help="only tables whose name contains this text")
args = parser.parse_args()

password = os.getenv("MSSQL_PASSWORD") or getpass.getpass(f"Password for {args.user}@{args.host}: ")
MAX_CELL = 30  # long values are cut so a row fits on screen


def cell(value) -> str:
    text = "NULL" if value is None else str(value).replace("\n", " ")
    return text if len(text) <= MAX_CELL else text[: MAX_CELL - 1] + "…"


def print_table(columns: list[str], rows: list[tuple]) -> None:
    data = [[cell(v) for v in row] for row in rows]
    widths = [max(len(c), *(len(r[i]) for r in data)) if data else len(c) for i, c in enumerate(columns)]
    line = "+".join("-" * (w + 2) for w in widths)
    print("  " + " | ".join(c.ljust(w) for c, w in zip(columns, widths)))
    print("  " + line)
    for r in data:
        print("  " + " | ".join(v.ljust(w) for v, w in zip(r, widths)))


with pymssql.connect(
    server=args.host, port=args.port, user=args.user, password=password,
    database=args.database, login_timeout=10, timeout=60,
) as conn:
    cur = conn.cursor()
    cur.execute("SELECT @@VERSION")
    print(f"Connected: {args.host}:{args.port} / {args.database}")
    print(cur.fetchone()[0].splitlines()[0], "\n")

    cur.execute(
        "SELECT TABLE_SCHEMA, TABLE_NAME FROM INFORMATION_SCHEMA.TABLES "
        "WHERE TABLE_TYPE = 'BASE TABLE' AND TABLE_NAME LIKE %s ORDER BY TABLE_SCHEMA, TABLE_NAME",
        (f"%{args.table}%",),
    )
    tables = cur.fetchall()
    print(f"{len(tables)} tables\n")

    for schema, name in tables:
        full = f"[{schema}].[{name}]"  # names come from the database itself, bracket-quoted
        cur.execute(f"SELECT COUNT(*) FROM {full}")
        count = cur.fetchone()[0]
        cur.execute(f"SELECT TOP {args.rows} * FROM {full}")
        columns = [d[0] for d in cur.description]
        rows = cur.fetchall()
        print("=" * 80)
        print(f"{schema}.{name}  ({count:,} rows, {len(columns)} columns)")
        print_table(columns, rows)
        print()
