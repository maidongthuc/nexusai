"""NEXUS AI - the user's own databases: SQL Server, PostgreSQL, MySQL.

Connect, read the schema, run READ-ONLY queries. No LangChain here: agent.py turns this into
tools for the agent, api.py stores the connections (password encrypted with encrypt/decrypt).

Read-only, in layers:
  1. check_read_only(): one SELECT / WITH statement, no write / admin keywords
  2. the session itself is read-only where the database supports it (PostgreSQL, MySQL)
  3. every query runs in a transaction that is rolled back
  Best of all: connect with a database user that can only read (e.g. SQL Server db_datareader).
"""

from __future__ import annotations

import csv
import datetime as dt
import decimal
import io
import os
import re
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from cryptography.fernet import Fernet, InvalidToken

KINDS: dict[str, dict[str, Any]] = {
    "mssql": {"label": "SQL Server", "port": 1433},
    "postgres": {"label": "PostgreSQL", "port": 5432},
    "mysql": {"label": "MySQL", "port": 3306},
}
NAME_RE = re.compile(r"^[a-z][a-z0-9_]{1,39}$")  # connection name, used by the agent's tools
MAX_CELL = 300                                    # characters per value shown to the model


@dataclass
class DbConfig:
    kind: str
    host: str
    port: int | None
    database: str
    username: str
    password: str
    timeout: int = 30  # seconds per query

    @property
    def label(self) -> str:
        return KINDS[self.kind]["label"]


# ---------------------------------------------------------------- password encryption
_KEY_FILE = Path(os.getenv("NEXUS_SECRET_KEY_FILE", Path(__file__).resolve().parent / "nexus.key"))


def _fernet() -> Fernet:
    """Key from NEXUS_SECRET_KEY, else from nexus.key (created on first use, owner-only)."""
    key = os.getenv("NEXUS_SECRET_KEY")
    if not key:
        if not _KEY_FILE.exists():
            _KEY_FILE.write_bytes(Fernet.generate_key())
            _KEY_FILE.chmod(0o600)
        key = _KEY_FILE.read_text().strip()
    return Fernet(key)


def encrypt(text: str) -> str:
    return _fernet().encrypt(text.encode()).decode()


def decrypt(token: str) -> str:
    try:
        return _fernet().decrypt(token.encode()).decode()
    except InvalidToken as err:
        raise ValueError("Saved password cannot be decrypted (the secret key changed). Enter it again.") from err


# ---------------------------------------------------------------- connect
def connect(cfg: DbConfig):
    """A DB-API connection. All three drivers use the %(name)s parameter style."""
    port = cfg.port or KINDS[cfg.kind]["port"]
    if cfg.kind == "mssql":
        import pymssql

        return pymssql.connect(
            server=cfg.host, port=port, user=cfg.username, password=cfg.password, database=cfg.database,
            login_timeout=10, timeout=cfg.timeout, autocommit=False,
        )
    if cfg.kind == "postgres":
        import psycopg

        return psycopg.connect(
            host=cfg.host, port=port, dbname=cfg.database, user=cfg.username, password=cfg.password,
            connect_timeout=10,
            options=f"-c statement_timeout={cfg.timeout * 1000} -c default_transaction_read_only=on",
            # client-side binding (like the other drivers): "%(x)s IS NULL" and CONCAT(%(x)s, ...)
            # work without type casts
            cursor_factory=psycopg.ClientCursor,
        )
    if cfg.kind == "mysql":
        import pymysql

        conn = pymysql.connect(
            host=cfg.host, port=port, user=cfg.username, password=cfg.password, database=cfg.database,
            connect_timeout=10, read_timeout=cfg.timeout, charset="utf8mb4",
        )
        with conn.cursor() as cur:
            cur.execute("SET SESSION TRANSACTION READ ONLY")
        return conn
    raise ValueError(f"Unknown database type: {cfg.kind}")


def quote(cfg: DbConfig, schema: str | None, name: str) -> str:
    """Quoted (schema.)name for this database."""
    if cfg.kind == "mssql":
        q = lambda s: "[" + s.replace("]", "]]") + "]"  # noqa: E731
    elif cfg.kind == "mysql":
        q = lambda s: "`" + s.replace("`", "``") + "`"  # noqa: E731
    else:
        q = lambda s: '"' + s.replace('"', '""') + '"'  # noqa: E731
    return f"{q(schema)}.{q(name)}" if schema else q(name)


# ---------------------------------------------------------------- read-only check
_FORBIDDEN = re.compile(
    r"\b(INSERT|UPDATE|DELETE|MERGE|UPSERT|DROP|ALTER|CREATE|TRUNCATE|RENAME|EXEC|EXECUTE|CALL|"
    r"GRANT|REVOKE|DENY|BACKUP|RESTORE|SHUTDOWN|DBCC|INTO|COPY|SET|DECLARE|USE|"
    r"OPENROWSET|OPENQUERY|OPENDATASOURCE|OPENXML|BULK|WAITFOR|KILL|RECONFIGURE|"
    r"XP_\w+|SP_\w+|PG_SLEEP|PG_READ_FILE|PG_READ_BINARY_FILE|PG_LS_DIR|LO_IMPORT|LO_EXPORT|DBLINK\w*|"
    r"SLEEP|BENCHMARK|OUTFILE|DUMPFILE)\b",
    re.IGNORECASE,
)


def _strip_literals(sql: str) -> str:
    """SQL without comments and string / quoted-identifier contents (for keyword checks)."""
    sql = re.sub(r"--[^\n]*|/\*.*?\*/", " ", sql, flags=re.DOTALL)
    return re.sub(r"'(?:[^']|'')*'|\"(?:[^\"]|\"\")*\"|\[[^\]]*\]|`[^`]*`", "''", sql)


def check_read_only(sql: str) -> str:
    """The SQL, trimmed, if it is a single read-only query; else ValueError."""
    sql = sql.strip().rstrip(";").strip()
    bare = _strip_literals(sql)
    if not sql:
        raise ValueError("SQL is empty.")
    if ";" in bare:
        raise ValueError("Only one statement is allowed.")
    if not re.match(r"^\s*\(?\s*(SELECT|WITH)\b", bare, re.IGNORECASE):
        raise ValueError("Only read-only queries are allowed: the SQL must start with SELECT or WITH.")
    if found := _FORBIDDEN.search(bare):
        raise ValueError(f'Not allowed in a read-only query: "{found.group(0)}".')
    return sql


def _pyformat(sql: str) -> str:
    """Escape literal % (e.g. LIKE 'A%') so only %(name)s placeholders are parameters."""
    return re.sub(r"%(?!\()", "%%", sql.replace("%%", "%"))


# ---------------------------------------------------------------- queries
def _value(v: Any) -> Any:
    if v is None or isinstance(v, (int, float, str, bool)):
        return v
    if isinstance(v, decimal.Decimal):
        return float(v) if v != v.to_integral_value() else int(v)
    if isinstance(v, (dt.datetime, dt.date, dt.time)):
        return v.isoformat(sep=" ") if isinstance(v, dt.datetime) else v.isoformat()
    if isinstance(v, (bytes, bytearray, memoryview)):
        return f"<{len(bytes(v))} bytes>"
    if isinstance(v, uuid.UUID):
        return str(v)
    return str(v)


def run_query(cfg: DbConfig, sql: str, params: dict | None = None, max_rows: int = 200,
              check: bool = True) -> dict:
    """{"columns": [...], "rows": [[...]], "truncated": bool}. Read-only (see module doc)."""
    if check:
        sql = check_read_only(sql)
    conn = connect(cfg)
    try:
        cur = conn.cursor()
        if params:
            cur.execute(_pyformat(sql), params)
        else:  # no parameters: run as written (a literal % stays as it is)
            cur.execute(sql)
        columns = [d[0] for d in cur.description or []]
        rows = cur.fetchmany(max_rows + 1) if columns else []
        return {
            "columns": columns,
            "rows": [[_value(v) for v in row] for row in rows[:max_rows]],
            "truncated": len(rows) > max_rows,
        }
    finally:
        try:
            conn.rollback()
        finally:
            conn.close()


def to_markdown(result: dict, limit: int) -> str:
    """Result -> Markdown table (first `limit` rows) for the model."""
    cols, rows = result["columns"], result["rows"]
    if not cols:
        return "(no result set)"
    if not rows:
        return "(0 rows) columns: " + ", ".join(cols)

    def cell(v: Any) -> str:
        text = "NULL" if v is None else str(v).replace("\n", " ").replace("|", "\\|")
        return text if len(text) <= MAX_CELL else text[: MAX_CELL - 1] + "…"

    lines = ["| " + " | ".join(cols) + " |", "|" + "---|" * len(cols)]
    lines += ["| " + " | ".join(cell(v) for v in row) + " |" for row in rows[:limit]]
    return "\n".join(lines)


def to_csv(result: dict) -> bytes:
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(result["columns"])
    writer.writerows(result["rows"])
    return buf.getvalue().encode("utf-8-sig")  # BOM: Excel opens UTF-8 correctly


# ---------------------------------------------------------------- schema
def _rows(cur, sql: str, params: tuple = ()) -> list[tuple]:
    cur.execute(sql, params) if params else cur.execute(sql)
    return cur.fetchall()


def introspect(cfg: DbConfig) -> dict:
    """{"tables": [{"schema", "name", "type": "table" | "view", "rows", "columns": [{"name", "type",
    "nullable", "pk"}], "fks": [{"column", "ref_table", "ref_column"}]}]} of the whole database."""
    conn = connect(cfg)
    try:
        cur = conn.cursor()
        if cfg.kind == "mysql":
            where, params = "TABLE_SCHEMA = %s", (cfg.database,)
        elif cfg.kind == "postgres":
            where, params = "TABLE_SCHEMA NOT IN ('pg_catalog', 'information_schema')", ()
        else:
            where, params = "TABLE_SCHEMA <> 'sys'", ()

        tables: dict[tuple[str, str], dict] = {}
        for schema, name, ttype in _rows(cur, f"SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE FROM INFORMATION_SCHEMA.TABLES WHERE {where} ORDER BY 1, 2", params):
            tables[(schema, name)] = {
                "schema": schema, "name": name, "type": "view" if "VIEW" in ttype.upper() else "table",
                "rows": None, "columns": [], "fks": [],
            }

        for schema, table, col, dtype, length, nullable in _rows(
            cur,
            "SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, DATA_TYPE, CHARACTER_MAXIMUM_LENGTH, IS_NULLABLE "
            f"FROM INFORMATION_SCHEMA.COLUMNS WHERE {where} ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION",
            params,
        ):
            if (schema, table) in tables:
                full_type = f"{dtype}({'max' if length == -1 else length})" if length else dtype
                tables[(schema, table)]["columns"].append(
                    {"name": col, "type": full_type, "nullable": nullable == "YES", "pk": False})

        pk_where = where.replace("TABLE_SCHEMA", "tc.TABLE_SCHEMA")
        for schema, table, col in _rows(
            cur,
            "SELECT tc.TABLE_SCHEMA, tc.TABLE_NAME, k.COLUMN_NAME FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc "
            "JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE k ON k.CONSTRAINT_NAME = tc.CONSTRAINT_NAME "
            "AND k.TABLE_SCHEMA = tc.TABLE_SCHEMA AND k.TABLE_NAME = tc.TABLE_NAME "
            f"WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY' AND {pk_where}",
            params,
        ):
            for c in tables.get((schema, table), {}).get("columns", []):
                if c["name"] == col:
                    c["pk"] = True

        for schema, table, col, ref_schema, ref_table, ref_col in _foreign_keys(cfg, cur):
            if (schema, table) in tables:
                ref = ref_table if ref_schema in (None, schema) else f"{ref_schema}.{ref_table}"
                tables[(schema, table)]["fks"].append({"column": col, "ref_table": ref, "ref_column": ref_col})

        for schema, table, count in _row_counts(cfg, cur):
            if (schema, table) in tables:
                tables[(schema, table)]["rows"] = int(count) if count is not None and count >= 0 else None
        return {"tables": list(tables.values())}
    finally:
        try:
            conn.rollback()
        finally:
            conn.close()


def _foreign_keys(cfg: DbConfig, cur) -> list[tuple]:
    if cfg.kind == "mssql":
        return _rows(cur, """
            SELECT SCHEMA_NAME(t.schema_id), t.name, c.name, SCHEMA_NAME(rt.schema_id), rt.name, rc.name
            FROM sys.foreign_key_columns f
            JOIN sys.tables t ON t.object_id = f.parent_object_id
            JOIN sys.columns c ON c.object_id = f.parent_object_id AND c.column_id = f.parent_column_id
            JOIN sys.tables rt ON rt.object_id = f.referenced_object_id
            JOIN sys.columns rc ON rc.object_id = f.referenced_object_id AND rc.column_id = f.referenced_column_id""")
    if cfg.kind == "mysql":
        return _rows(cur, """
            SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, REFERENCED_TABLE_SCHEMA, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME
            FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
            WHERE TABLE_SCHEMA = %s AND REFERENCED_TABLE_NAME IS NOT NULL""", (cfg.database,))
    return _rows(cur, """
        SELECT k.table_schema, k.table_name, k.column_name, u.table_schema, u.table_name, u.column_name
        FROM information_schema.referential_constraints r
        JOIN information_schema.key_column_usage k
          ON k.constraint_name = r.constraint_name AND k.constraint_schema = r.constraint_schema
        JOIN information_schema.key_column_usage u
          ON u.constraint_name = r.unique_constraint_name AND u.constraint_schema = r.unique_constraint_schema
         AND u.ordinal_position = k.position_in_unique_constraint""")


def _row_counts(cfg: DbConfig, cur) -> list[tuple]:
    """Approximate row counts from the catalog (fast, no COUNT(*) on big tables)."""
    if cfg.kind == "mssql":
        return _rows(cur, """
            SELECT s.name, t.name, SUM(p.rows) FROM sys.tables t
            JOIN sys.schemas s ON s.schema_id = t.schema_id
            JOIN sys.partitions p ON p.object_id = t.object_id AND p.index_id IN (0, 1)
            GROUP BY s.name, t.name""")
    if cfg.kind == "mysql":
        return _rows(cur, "SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_ROWS FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = %s", (cfg.database,))
    return _rows(cur, """
        SELECT n.nspname, c.relname, c.reltuples::bigint FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema')""")


def sample_rows(cfg: DbConfig, schema: str, table: str, n: int = 5) -> dict:
    name = quote(cfg, schema, table)
    sql = f"SELECT TOP {n} * FROM {name}" if cfg.kind == "mssql" else f"SELECT * FROM {name} LIMIT {n}"
    return run_query(cfg, sql, max_rows=n, check=False)  # built here from catalog names, not user SQL


def column_values(cfg: DbConfig, schema: str, table: str, column: str, n: int = 50) -> dict:
    """The most common values of one column with their counts (status codes, types, units...).
    Table / column must be names from the schema: they are quoted, never taken from free text."""
    col = quote(cfg, None, column)
    name = quote(cfg, schema, table)
    if cfg.kind == "mssql":
        sql = f"SELECT TOP {n} {col} AS value, COUNT(*) AS count FROM {name} GROUP BY {col} ORDER BY COUNT(*) DESC"
    else:
        sql = f"SELECT {col} AS value, COUNT(*) AS count FROM {name} GROUP BY {col} ORDER BY COUNT(*) DESC LIMIT {n}"
    return run_query(cfg, sql, max_rows=n, check=False)


def find_column(table: dict, name: str) -> dict | None:
    want = name.strip().strip("[]`\"").lower()
    return next((c for c in table["columns"] if c["name"].lower() == want), None)


def search_schema(schema_info: dict, keyword: str, limit: int = 60) -> list[str]:
    """Tables and columns whose name contains `keyword` (case-insensitive), e.g. "knife", "date"."""
    want = keyword.strip().lower()
    hits = []
    for t in schema_info.get("tables", []):
        full = f"{t['schema']}.{t['name']}"
        if want in t["name"].lower():
            hits.append(f"table  {full} ({t['type']}, {len(t['columns'])} columns)")
        hits += [f"column {full}.{c['name']} {c['type']}" for c in t["columns"] if want in c["name"].lower()]
    return hits[:limit]


def find_table(schema_info: dict, name: str) -> dict | None:
    """Table by "name" or "schema.name" (case-insensitive)."""
    want = name.strip().strip("[]`\"").lower()
    for t in schema_info.get("tables", []):
        if want in (t["name"].lower(), f"{t['schema']}.{t['name']}".lower()):
            return t
    return None


def describe(table: dict) -> str:
    """One table as text for the model."""
    head = f"{table['schema']}.{table['name']} ({table['type']}"
    head += f", ~{table['rows']:,} rows)" if table.get("rows") is not None else ")"
    lines = [head]
    for c in table["columns"]:
        flags = (" PK" if c["pk"] else "") + ("" if c["nullable"] else " NOT NULL")
        lines.append(f"  - {c['name']} {c['type']}{flags}")
    for fk in table["fks"]:
        lines.append(f"  FK {fk['column']} -> {fk['ref_table']}.{fk['ref_column']}")
    return "\n".join(lines)
