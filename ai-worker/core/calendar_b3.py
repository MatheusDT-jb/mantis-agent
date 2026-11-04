"""B3 trading calendar (weekends + B3/BVMF holidays from the `holidays` package)."""

from __future__ import annotations

from datetime import date, timedelta
from functools import lru_cache

import holidays


@lru_cache(maxsize=32)
def _b3(year: int) -> dict:
    return dict(holidays.financial_holidays("BVMF", years=year))


def holiday_name(d: date) -> str | None:
    return _b3(d.year).get(d)


def is_business_day(d: date) -> bool:
    return d.weekday() < 5 and holiday_name(d) is None


def next_trading_day(d: date) -> date:
    n = d + timedelta(days=1)
    while not is_business_day(n):
        n += timedelta(days=1)
    return n


def describe(d: date) -> str:
    wd = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"][d.weekday()]
    h = holiday_name(d)
    return f"{d.isoformat()} ({wd}{', ' + h if h else ''})"
