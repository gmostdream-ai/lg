# -*- coding: utf-8 -*-
"""Threads 排期：每天 1 条。美东：工作日 07:00–12:00，周末 08:00–11:00；与 Facebook / Instagram 同一美东日期不安排同一视频。"""
from _social_schedule_engine import run_scheduler

THREADS_POSTS_PER_DAY = 1

if __name__ == "__main__":
    raise SystemExit(run_scheduler(
        platform="Threads",
        schedule_col="threads排期",
        status_col="threads发布状态",
        posts_per_day=THREADS_POSTS_PER_DAY,
        weekday_window=(7 * 60, 12 * 60),
        weekend_window=(8 * 60, 11 * 60),
        avoid_schedule_cols=["facebook排期", "instagram排期"],
        required_avoid_cols=["facebook排期"],
        grid_minutes=5,
    ))
