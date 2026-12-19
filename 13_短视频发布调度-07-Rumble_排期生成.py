# -*- coding: utf-8 -*-
"""为 videos_master.csv 生成 Rumble Scheduled 发布时间。

用法：将本脚本与 videos_master.csv 放在同一目录，先运行分类脚本，再运行本脚本：
    python 15_Rumble_排期生成.py

排期规则：
- 有商品链接、视频渲染成功、本地素材标识齐全、Rumble 主分类已填写；
- 只处理 rumble排期 为空 且 rumble发布状态 为空的记录；
- 已有排期永不覆盖，已发布/已有状态的记录不会重新进入候选；
- 随机打乱待排期记录，并尽量避免连续相同主题；
- 沿用现有 Pinterest/TikTok 的美东发布时间窗口：
    工作日 17:00–21:00 ET；周末 15:00–21:00 ET；
- 每个美东自然日安排 RUMBLES_PER_DAY 条，默认 2 条；
- 每条在对应时间窗口内随机选择任意分钟（00–59），不做 5 分钟或 30 分钟取整；
- 最终以 Asia/Shanghai 时间写入 CSV，格式 NNN-YYYY-MM-DD HH:MM。

可调整参数：RUMBLES_PER_DAY、工作日/周末时间窗口。
"""

from __future__ import annotations

import os
import re
import random
import shutil
from datetime import datetime, timedelta, time
from zoneinfo import ZoneInfo
from typing import Dict, List, Optional, Tuple

import pandas as pd


SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
CSV_FILE = os.path.join(SCRIPT_DIR, "videos_master.csv")

CN_TZ = ZoneInfo("Asia/Shanghai")
ET_TZ = ZoneInfo("America/New_York")

# 每个美东自然日安排数量。初始与 Pinterest 一样为 2 条。
RUMBLES_PER_DAY = 2

# 时间窗口按美东当地时间解释，自动处理夏令时。
WEEKDAY_START = 17 * 60  # 17:00 ET
WEEKDAY_END = 21 * 60    # 21:00 ET（不包含）
WEEKEND_START = 15 * 60  # 15:00 ET
WEEKEND_END = 21 * 60    # 21:00 ET（不包含）

RUMBLE_COLS = [
    "rumble主分类",
    "rumble次分类",
    "rumble排期",
    "rumble发布状态",
]

SCHEDULE_RE = re.compile(r"^(\d+)-(\d{4}-\d{2}-\d{2} \d{2}:\d{2})$")


def safe_str(value: object) -> str:
    if value is None:
        return ""
    value = str(value).strip()
    return "" if value.lower() in {"nan", "none"} else value


def parse_existing_schedule(value: object) -> Tuple[Optional[int], Optional[datetime]]:
    """解析 NNN-YYYY-MM-DD HH:MM；非空但格式错误时停止，避免误排。"""
    text = safe_str(value)
    if not text:
        return None, None

    match = SCHEDULE_RE.fullmatch(text)
    if not match:
        raise ValueError(
            f"发现无法识别的 rumble排期：{text!r}。"
            "正确格式应为 NNN-YYYY-MM-DD HH:MM，例如 001-2026-12-20 09:17。"
        )

    number = int(match.group(1))
    dt_cn = datetime.strptime(match.group(2), "%Y-%m-%d %H:%M").replace(tzinfo=CN_TZ)
    return number, dt_cn


def get_day_window(et_date) -> Tuple[int, int]:
    """返回对应美东日期的窗口起止分钟。"""
    if et_date.weekday() in (5, 6):
        return WEEKEND_START, WEEKEND_END
    return WEEKDAY_START, WEEKDAY_END


def generate_slots(
    start_et_date,
    now_cn: datetime,
    max_existing_dt: Optional[datetime],
    existing_by_et_date: Dict[object, List[datetime]],
):
    """按美东日期生成未来排期；每天分段，段内随机选取任意分钟。"""
    if RUMBLES_PER_DAY < 1:
        raise ValueError("RUMBLES_PER_DAY 必须至少为 1")

    et_date = start_et_date
    while True:
        day_start, day_end = get_day_window(et_date)
        block_size = (day_end - day_start) / RUMBLES_PER_DAY
        existing_times = existing_by_et_date.get(et_date, [])
        needed = max(0, RUMBLES_PER_DAY - len(existing_times))

        if needed > 0:
            occupied_blocks = set()
            for old_dt_cn in existing_times:
                old_dt_et = old_dt_cn.astimezone(ET_TZ)
                old_minute = old_dt_et.hour * 60 + old_dt_et.minute
                if day_start <= old_minute < day_end:
                    block_index = min(
                        RUMBLES_PER_DAY - 1,
                        int((old_minute - day_start) / block_size),
                    )
                    occupied_blocks.add(block_index)

            generated_today = 0
            for block_index in range(RUMBLES_PER_DAY):
                if generated_today >= needed:
                    break
                if block_index in occupied_blocks:
                    continue

                block_start = int(round(day_start + block_index * block_size))
                block_end = int(round(day_start + (block_index + 1) * block_size))
                candidates: List[datetime] = []

                # 分钟级候选：不做整点、5 分钟或 30 分钟取整。
                for minute_of_day in range(block_start, block_end):
                    hour, minute = divmod(minute_of_day, 60)
                    dt_et = datetime(
                        et_date.year,
                        et_date.month,
                        et_date.day,
                        hour,
                        minute,
                        tzinfo=ET_TZ,
                    )
                    dt_cn = dt_et.astimezone(CN_TZ)

                    if dt_cn <= now_cn:
                        continue
                    if max_existing_dt is not None and dt_cn <= max_existing_dt:
                        continue
                    if any(dt_cn == old_dt for old_dt in existing_times):
                        continue

                    candidates.append(dt_cn)

                if candidates:
                    yield random.choice(candidates)
                    generated_today += 1

        et_date += timedelta(days=1)


def backup_csv() -> str:
    stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    backup_file = os.path.join(
        SCRIPT_DIR, f"videos_master.before_rumble_schedule_{stamp}.csv.bak"
    )
    shutil.copy2(CSV_FILE, backup_file)
    return backup_file


def save_df(df: pd.DataFrame) -> None:
    """保留其他列相对顺序，把 Rumble 四列放到末尾。"""
    for col in RUMBLE_COLS:
        if col not in df.columns:
            df[col] = ""
    other_cols = [col for col in df.columns if col not in RUMBLE_COLS]
    df = df[other_cols + RUMBLE_COLS]
    df.to_csv(CSV_FILE, index=False, encoding="utf-8-sig", lineterminator="\n")


def main() -> int:
    if not os.path.isfile(CSV_FILE):
        print(f"找不到 CSV：{CSV_FILE}")
        print("请将本脚本与 videos_master.csv 放在同一目录。")
        return 1

    try:
        df = pd.read_csv(
            CSV_FILE,
            encoding="utf-8-sig",
            dtype=str,
            keep_default_na=False,
        )
    except Exception as exc:
        print(f"读取 CSV 失败：{exc}")
        return 1

    required = [
        "商品链接",
        "主题英文名",
        "s1渲染状态",
        "tiktok本地标识",
    ]
    missing = [col for col in required if col not in df.columns]
    if missing:
        print(f"CSV 缺少必要字段：{missing}")
        return 1

    unnamed_cols = [col for col in df.columns if str(col).startswith("Unnamed:")]
    if unnamed_cols:
        df.drop(columns=unnamed_cols, inplace=True)
        print(f"已清理空白列：{len(unnamed_cols)} 列")

    for col in RUMBLE_COLS:
        if col not in df.columns:
            df[col] = ""

    # 解析全部已有 Rumble 排期，不论其当前状态如何，确保不覆盖并正确接续编号。
    max_number = 0
    max_dt: Optional[datetime] = None
    max_row_idx = None
    existing_by_et_date: Dict[object, List[datetime]] = {}
    existing_schedule_count = 0

    try:
        for idx, row in df.iterrows():
            number, dt_cn = parse_existing_schedule(row.get("rumble排期"))
            if number is None or dt_cn is None:
                continue

            existing_schedule_count += 1
            max_number = max(max_number, number)
            et_date = dt_cn.astimezone(ET_TZ).date()
            existing_by_et_date.setdefault(et_date, []).append(dt_cn)

            if max_dt is None or dt_cn > max_dt:
                max_dt = dt_cn
                max_row_idx = idx
    except ValueError as exc:
        print(f"排期数据检查失败：{exc}")
        print("未修改 CSV。请先检查并修正该单元格。")
        return 1

    product_ok = df["商品链接"].apply(safe_str) != ""
    render_ok = df["s1渲染状态"].apply(lambda v: safe_str(v) == "渲染成功")
    local_id_ok = df["tiktok本地标识"].apply(safe_str) != ""
    primary_ok = df["rumble主分类"].apply(safe_str) != ""
    schedule_empty = df["rumble排期"].apply(safe_str) == ""
    status_empty = df["rumble发布状态"].apply(safe_str) == ""

    valid_mask = product_ok & render_ok & local_id_ok & primary_ok
    pending_mask = valid_mask & schedule_empty & status_empty
    pending_indices = list(df[pending_mask].index)

    print("========== Rumble 排期检查 ==========")
    print(f"CSV 总行数：{len(df)}")
    print(f"有商品链接：{int(product_ok.sum())}")
    print(f"视频渲染成功：{int(render_ok.sum())}")
    print(f"本地素材标识非空：{int(local_id_ok.sum())}")
    print(f"主分类已填写：{int(primary_ok.sum())}")
    print(f"有效且符合发布条件：{int(valid_mask.sum())}")
    print(f"已有有效 Rumble 排期：{existing_schedule_count}")
    print(f"本次待排期：{len(pending_indices)}")
    print(f"每日排期数量：{RUMBLES_PER_DAY} 条")
    print("美东时间窗口：工作日 17:00–21:00；周末 15:00–21:00")
    print("随机分钟：00–59，不做时间取整")

    if not pending_indices:
        print("没有需要新排期的记录，CSV 未修改。")
        return 0

    random.shuffle(pending_indices)

    # 上一条主题取当前最晚排期的行，用于避免新旧队列衔接处连续同主题。
    last_theme = ""
    if max_row_idx is not None:
        last_theme = safe_str(df.loc[max_row_idx, "主题英文名"])

    now_cn = datetime.now(CN_TZ)
    start_et_date = now_cn.astimezone(ET_TZ).date()
    if max_dt is not None:
        max_et_date = max_dt.astimezone(ET_TZ).date()
        if max_et_date > start_et_date:
            start_et_date = max_et_date

    slot_gen = generate_slots(
        start_et_date=start_et_date,
        now_cn=now_cn,
        max_existing_dt=max_dt,
        existing_by_et_date=existing_by_et_date,
    )

    current_number = max_number
    assigned = 0
    remaining = pending_indices[:]

    while remaining:
        candidates = [
            idx for idx in remaining
            if safe_str(df.loc[idx, "主题英文名"]) != last_theme
        ]
        if not candidates:
            candidates = remaining[:]

        chosen_idx = random.choice(candidates)

        try:
            slot_cn = next(slot_gen)
        except StopIteration:
            print("可用排期时段已耗尽，剩余视频暂未安排。")
            break

        current_number += 1
        schedule_value = f"{current_number:03d}-{slot_cn.strftime('%Y-%m-%d %H:%M')}"
        df.at[chosen_idx, "rumble排期"] = schedule_value

        last_theme = safe_str(df.loc[chosen_idx, "主题英文名"])
        remaining.remove(chosen_idx)
        assigned += 1

        print(
            f"排期 {schedule_value} -> "
            f"{last_theme} | {safe_str(df.loc[chosen_idx, '主标题'])[:60]}"
        )

    if assigned == 0:
        print("没有生成新排期，CSV 未修改。")
        return 0

    try:
        backup_file = backup_csv()
        save_df(df)
    except Exception as exc:
        print(f"保存失败：{exc}")
        return 1

    print("========== Rumble 排期完成 ==========")
    print(f"本次新增排期：{assigned} 行")
    print(f"当前最大编号：{current_number:03d}")
    print(f"备份文件：{backup_file}")
    print(f"已写入：{CSV_FILE}")
    print("已有 Rumble 排期、发布状态及其他平台字段均未主动覆盖。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
