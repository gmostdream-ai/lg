# -*- coding: utf-8 -*-
"""Instagram Reels 排期：每天 1 条。美东：工作日 09:00–20:00，周末 10:00–18:00；与 Facebook / Threads 同一美东日期不安排同一视频。"""
from _social_schedule_engine import run_scheduler

INSTAGRAM_POSTS_PER_DAY = 1

if __name__ == "__main__":
    raise SystemExit(run_scheduler(
        platform="Instagram",
        schedule_col="instagram排期",
        status_col="instagram发布状态",
        posts_per_day=INSTAGRAM_POSTS_PER_DAY,
        weekday_window=(9 * 60, 20 * 60),
        weekend_window=(10 * 60, 18 * 60),
        avoid_schedule_cols=["facebook排期", "threads排期"],
        required_avoid_cols=["facebook排期"],
        grid_minutes=5,
    ))
