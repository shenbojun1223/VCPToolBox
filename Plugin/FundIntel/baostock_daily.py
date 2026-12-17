"""FundIntel historical daily market adapter. No file writes."""
import contextlib
import csv
import hashlib
import io
import json
import re
import socket
import sys
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, getcontext

CODE = re.compile(r"(?:sh\.60|sh\.68|sz\.00|sz\.30)[0-9]{4}")
CST = timezone(timedelta(hours=8))
getcontext().prec = 48


class Rejected(Exception):
    pass


def require(ok, reason):
    if not ok:
        raise Rejected(reason)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def records(result, required):
    require(result.error_code == "0", "QUERY_FAILED")
    fields = [str(x).lower() for x in result.fields]
    require(len(fields) == len(set(fields)), "DUPLICATE_FIELDS")
    require(set(required).issubset(fields), "SCHEMA_MISMATCH")
    count = 0
    while result.next():
        row = result.get_row_data()
        require(len(row) == len(fields), "ROW_WIDTH")
        count += 1
        require(count <= 20000, "ROW_LIMIT")
        yield dict(zip(fields, row))
    require(result.error_code == "0", "CURSOR_FAILED")


def number(value):
    require(isinstance(value, str) and
            re.fullmatch(r"-?[0-9]{1,24}(?:\.[0-9]{1,16})?", value),
            "INVALID_DECIMAL")
    return Decimal(value)


def validate_day(day):
    require(isinstance(day, str) and
            re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", day),
            "DATE_POLICY_BLOCKED")
    try:
        parsed = date.fromisoformat(day)
    except ValueError:
        raise Rejected("DATE_POLICY_BLOCKED")
    require(parsed.isoformat() == day and
            day >= "2026-12-01" and day != "2026-12-15" and
            parsed < datetime.now(CST).date(),
            "DATE_POLICY_BLOCKED")
    return day


def fetch_day(day, bs=None):
    day = validate_day(day)
    if bs is None:
        import baostock as bs
        socket.setdefaulttimeout(30)
    require(callable(getattr(bs, "query_daily_history_k_AStock", None)),
            "BATCH_API_UNAVAILABLE")
    require(bs.login().error_code == "0", "LOGIN_FAILED")
    names = {}
    quotes = {}
    try:
        result = bs.query_all_stock(day=day)
        for r in records(result, ("code", "code_name", "tradestatus")):
            code = r["code"]
            if not CODE.fullmatch(code):
                continue
            name = r["code_name"]
            require(code not in names, "DUPLICATE_SECURITY")
            require(name and name == name.strip() and len(name) <= 48 and
                    not any(x in name for x in "\r\n\0"), "INVALID_NAME")
            require(r["tradestatus"] in ("0", "1"), "UNKNOWN_STATUS")
            names[code] = (name, r["tradestatus"])
        require(4000 <= len(names) <= 10000, "UNIVERSE_COVERAGE")
        result = bs.query_daily_history_k_AStock(date=day)
        fields = ("date", "code", "amount", "pctchg", "adjustflag",
                  "tradestatus", "close", "preclose")
        for r in records(result, fields):
            require(r["date"] == day, "CROSS_DAY_REJECTED")
            code = r["code"]
            if not CODE.fullmatch(code):
                continue
            require(code not in quotes, "DUPLICATE_QUOTE")
            require(r["adjustflag"] == "3", "ADJUSTMENT_REJECTED")
            require(r["tradestatus"] in ("0", "1"), "UNKNOWN_QUOTE_STATUS")
            if r["tradestatus"] == "1":
                amount = number(r["amount"]) / Decimal(10000)
                change = number(r["pctchg"])
                require(amount >= 0 and number(r["close"]) > 0,
                        "INVALID_ACTIVE_QUOTE")
                quotes[code] = (amount, change, "1")
            else:
                quotes[code] = (
                    number(r["amount"]) / Decimal(10000)
                    if r["amount"] else None,
                    number(r["pctchg"]) if r["pctchg"] else None,
                    "0"
                )
    finally:
        with contextlib.suppress(Exception):
            bs.logout()

    require(names.keys() == quotes.keys(), "QUOTE_COVERAGE_MISMATCH")
    require(all(names[c][1] == quotes[c][2] for c in names),
            "STATUS_CONFLICT")
    require(len(quotes) >= 4000, "QUOTES_COVERAGE")

    output = io.StringIO(newline="")
    writer = csv.writer(output, lineterminator="\n")
    writer.writerow(["code", "name", "amount_wan", "change_pct"])
    for code in sorted(names):
        name, status = names[code]
        quote = quotes.get(code)
        amount, change = quote[:2] if quote else (None, None)
        writer.writerow([
            code.replace(".", ""), name,
            format(amount, "f") if amount is not None else "",
            format(change, "f") if change is not None else ""
        ])
    data = output.getvalue().encode("utf-8")
    require(0 < len(data) <= 8388608, "SIZE_REJECTED")
    meta = {
        "schema": "F02-BAOSTOCK-MARKET-CANDIDATE-1",
        "day": day, "source": "baostock",
        "queries": ["query_all_stock", "query_daily_history_k_AStock"],
        "adjustflag": "3", "amountUnit": "wan",
        "rows": len(names), "quotes": len(quotes),
        "sha256": sha(data),
        "fetchedAt": datetime.now(timezone.utc).isoformat(timespec="milliseconds"),
        "productionPublished": False,
        "freeze_eligible": False,
        "trading_authority": False
    }
    return meta, data


def main():
    if len(sys.argv) != 2:
        return 2
    try:
        with contextlib.redirect_stdout(io.StringIO()), \
                contextlib.redirect_stderr(io.StringIO()):
            meta, data = fetch_day(sys.argv[1])
        header = json.dumps(meta, ensure_ascii=True,
                            separators=(",", ":")).encode("ascii")
        require(len(header) <= 65536, "METADATA_TOO_LARGE")
        sys.stdout.buffer.write(header + b"\n" + data)
        sys.stdout.buffer.flush()
        return 0
    except Rejected as exc:
        print(str(exc), file=sys.stderr)
        return 2
    except Exception:
        print("HISTORICAL_MARKET_UNAVAILABLE", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())