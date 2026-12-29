# -*- coding: utf-8 -*-
"""Facebook Reels 排期：每天 1 条。美东：工作日 09:00–19:00，周末 10:00–17:00。未来需要 2 条时只修改 FACEBOOK_POSTS_PER_DAY。"""
from _social_schedule_engine import run_scheduler

FACEBOOK_POSTS_PER_DAY = 1

if __name__ == "__main__":
    raise SystemExit(run_scheduler(
        platform="Facebook",
        schedule_col="facebook排期",
        status_col="facebook发布状态",
        posts_per_day=FACEBOOK_POSTS_PER_DAY,
        weekday_window=(9 * 60, 19 * 60),
        weekend_window=(10 * 60, 17 * 60),
        avoid_schedule_cols=["instagram排期", "threads排期"],
        grid_minutes=5,
    ))
