# -*- coding: utf-8 -*-
"""Facebook / Instagram / Threads 共用排期引擎。所有排期按美东自然日生成，CSV 保存中国时间。"""
from __future__ import annotations

import argparse
import os
import random
import re
import shutil
from collections import Counter, defaultdict
from datetime import datetime, timedelta
from typing import Dict, List, Optional, Tuple
from zoneinfo import ZoneInfo

import pandas as pd

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
CSV_FILE = os.path.join(SCRIPT_DIR, "videos_master.csv")
CN_TZ = ZoneInfo("Asia/Shanghai")
ET_TZ = ZoneInfo("America/New_York")
SCHEDULE_RE = re.compile(r"^(\d+)-(\d{4}-\d{2}-\d{2} \d{2}:\d{2})$")
BASE_REQUIRED_COLS = ["商品链接", "主题英文名", "s1渲染状态", "tiktok视频描述", "tiktok本地标识"]


def safe_str(value: object) -> str:
    if value is None:
        return ""
    text = str(value).strip()
    return "" if text.lower() in {"nan", "none"} else text


def parse_schedule(value: object, row_number: int, column: str) -> Tuple[Optional[int], Optional[datetime]]:
    text = safe_str(value)
    if not text:
        return None, None
    match = SCHEDULE_RE.fullmatch(text)
    if not match:
        raise ValueError(
            f"CSV 第 {row_number} 行的 {column} 无法识别：{text!r}；"
            "格式必须是 NNN-YYYY-MM-DD HH:MM。"
        )
    number = int(match.group(1))
    try:
        dt_cn = datetime.strptime(match.group(2), "%Y-%m-%d %H:%M").replace(tzinfo=CN_TZ)
    except ValueError as exc:
        raise ValueError(f"CSV 第 {row_number} 行的 {column} 日期/时间无效：{text!r}") from exc
    return number, dt_cn


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="社交平台短视频排期生成")
    parser.add_argument("--dry-run", action="store_true", help="只预览，不备份、不修改 CSV")
    parser.add_argument("--limit", type=int, default=None, help="本次最多新增 N 条（测试用）")
    return parser.parse_args()


def run_scheduler(
    *,
    platform: str,
    schedule_col: str,
    status_col: str,
    posts_per_day: int,
    weekday_window: Tuple[int, int],
    weekend_window: Tuple[int, int],
    avoid_schedule_cols: List[str],
    required_avoid_cols: Optional[List[str]] = None,
    grid_minutes: int = 5,
) -> int:
    args = parse_args()
    required_avoid_cols = required_avoid_cols or []

    if posts_per_day < 1:
        print("每日排期数量必须至少为 1。")
        return 1
    if grid_minutes < 1 or 60 % grid_minutes != 0:
        print("时间刻度必须是能够整除 60 的正整数分钟。")
        return 1
    if not os.path.isfile(CSV_FILE):
        print(f"找不到 CSV：{CSV_FILE}")
        print("请将本脚本与 videos_master.csv 放在同一目录。")
        return 1

    try:
        df = pd.read_csv(CSV_FILE, encoding="utf-8-sig", dtype=str, keep_default_na=False)
    except Exception as exc:
        print(f"读取 CSV 失败：{exc}")
        return 1

    missing = [col for col in BASE_REQUIRED_COLS if col not in df.columns]
    if missing:
        print(f"CSV 缺少必要字段：{missing}")
        print("未修改 CSV。")
        return 1

    if platform == "Facebook":
        legacy = [col for col in ("meta排期",) if col in df.columns]
        if legacy:
            print(f"发现旧字段 {legacy}。请先在 CSV 中把旧的 meta排期 表头直接改名为 facebook排期（meta发布状态 历史列可以保留），再运行 Facebook 排期。")
            print("为了防止旧排期被当作空白而重复安排，本脚本不会自动新增替代列。CSV 未修改。")
            return 1

    missing_required_avoid = [col for col in required_avoid_cols if col not in df.columns]
    if missing_required_avoid:
        print(f"CSV 缺少避免跨平台撞视频所需字段：{missing_required_avoid}")
        print("请先建立并保留 Facebook 排期列，再运行该平台脚本。CSV 未修改。")
        return 1

    unnamed_cols = [col for col in df.columns if str(col).startswith("Unnamed:")]
    if unnamed_cols:
        df.drop(columns=unnamed_cols, inplace=True)
        print(f"检测到空白列：{len(unnamed_cols)} 列；保存时会一并清理。")

    for col in (schedule_col, status_col):
        if col not in df.columns:
            df[col] = ""

    # 所有平台共用的素材标识唯一性检查。
    id_counts = Counter(safe_str(value) for value in df["tiktok本地标识"].tolist() if safe_str(value))

    max_number = 0
    max_dt: Optional[datetime] = None
    max_row_idx = None
    existing_by_et_date: Dict[object, List[datetime]] = defaultdict(list)
    seen_numbers: Dict[int, int] = {}
    seen_datetimes: Dict[datetime, int] = {}
    existing_count = 0

    try:
        for idx, row in df.iterrows():
            csv_row_number = idx + 2
            number, dt_cn = parse_schedule(row.get(schedule_col), csv_row_number, schedule_col)
            if number is None or dt_cn is None:
                continue
            if number in seen_numbers:
                raise ValueError(
                    f"{schedule_col} 编号重复：CSV 第 {seen_numbers[number]} 行与第 {csv_row_number} 行均为 {number:03d}。"
                )
            if dt_cn in seen_datetimes:
                raise ValueError(
                    f"{schedule_col} 时间重复：CSV 第 {seen_datetimes[dt_cn]} 行与第 {csv_row_number} 行均为 {dt_cn:%Y-%m-%d %H:%M}。"
                )
            seen_numbers[number] = csv_row_number
            seen_datetimes[dt_cn] = csv_row_number
            existing_count += 1
            max_number = max(max_number, number)
            et_date = dt_cn.astimezone(ET_TZ).date()
            existing_by_et_date[et_date].append(dt_cn)
            if max_dt is None or dt_cn > max_dt:
                max_dt = dt_cn
                max_row_idx = idx
    except ValueError as exc:
        print(f"排期数据检查失败：{exc}")
        print("未修改 CSV。请先修正对应单元格。")
        return 1

    # 建立“同一个视频已在哪些其他平台的美东日期排过期”的索引。
    cross_dates_by_id: Dict[str, set] = defaultdict(set)
    active_avoid_cols = [col for col in avoid_schedule_cols if col in df.columns]
    absent_optional = [col for col in avoid_schedule_cols if col not in df.columns]
    if absent_optional:
        print(f"提示：暂未发现可选跨平台排期列 {absent_optional}；已对现有字段执行避重。")

    try:
        for idx, row in df.iterrows():
            local_id = safe_str(row.get("tiktok本地标识"))
            if not local_id:
                continue
            for col in active_avoid_cols:
                _number, dt_cn = parse_schedule(row.get(col), idx + 2, col)
                if dt_cn is not None:
                    cross_dates_by_id[local_id].add(dt_cn.astimezone(ET_TZ).date())
    except ValueError as exc:
        print(f"跨平台排期数据检查失败：{exc}")
        print("未修改 CSV。请先修正对应单元格。")
        return 1

    product_ok = df["商品链接"].apply(lambda v: safe_str(v) != "")
    render_ok = df["s1渲染状态"].apply(lambda v: safe_str(v) == "渲染成功")
    local_id_ok = df["tiktok本地标识"].apply(lambda v: safe_str(v) != "")
    unique_id_ok = df["tiktok本地标识"].apply(
        lambda v: bool(safe_str(v)) and id_counts.get(safe_str(v), 0) == 1
    )
    description_ok = df["tiktok视频描述"].apply(lambda v: safe_str(v) != "")
    theme_ok = df["主题英文名"].apply(lambda v: safe_str(v) != "")
    valid_mask = product_ok & render_ok & local_id_ok & unique_id_ok & description_ok & theme_ok
    schedule_empty = df[schedule_col].apply(lambda v: safe_str(v) == "")
    status_empty = df[status_col].apply(lambda v: safe_str(v) == "")
    pending_indices = list(df[valid_mask & schedule_empty & status_empty].index)

    print(f"========== {platform} 排期检查 ==========")
    print(f"CSV 总行数：{len(df)}")
    print(f"视频渲染成功：{int(render_ok.sum())}")
    print(f"本地素材标识唯一：{int(unique_id_ok.sum())}")
    print(f"有效且符合 {platform} 排期条件：{int(valid_mask.sum())}")
    print(f"已有 {platform} 排期：{existing_count} 行")
    print(f"本次待排期：{len(pending_indices)} 行")
    print(f"每天排期数量：{posts_per_day} 条")
    print(f"美东时间窗口：工作日 {weekday_window[0]//60:02d}:{weekday_window[0]%60:02d}–{weekday_window[1]//60:02d}:{weekday_window[1]%60:02d}；周末 {weekend_window[0]//60:02d}:{weekend_window[0]%60:02d}–{weekend_window[1]//60:02d}:{weekend_window[1]%60:02d}")
    print(f"时间刻度：每 {grid_minutes} 分钟一个候选；CSV 保存为 Asia/Shanghai（中国时间）。")
    print(f"跨平台同视频同美东日期避重字段：{active_avoid_cols or '无'}")

    if not pending_indices:
        print(f"没有需要新增 {platform} 排期的记录，CSV 未修改。")
        return 0
    if args.limit is not None and args.limit < 1:
        print("--limit 必须至少为 1。")
        return 1

    random.shuffle(pending_indices)

    last_theme = safe_str(df.loc[max_row_idx, "主题英文名"]) if max_row_idx is not None else ""
    now_cn = datetime.now(CN_TZ)
    start_et_date = datetime.now(ET_TZ).date()
    if max_dt is not None:
        max_et_date = max_dt.astimezone(ET_TZ).date()
        if max_et_date > start_et_date:
            start_et_date = max_et_date

    def generate_slots():
        et_date = start_et_date
        while True:
            day_start, day_end = weekend_window if et_date.weekday() in (5, 6) else weekday_window
            block_size = (day_end - day_start) / posts_per_day
            old_times = existing_by_et_date.get(et_date, [])
            needed = max(0, posts_per_day - len(old_times))
            if needed > 0:
                occupied_blocks = set()
                for old_dt_cn in old_times:
                    old_et = old_dt_cn.astimezone(ET_TZ)
                    old_minute = old_et.hour * 60 + old_et.minute
                    if day_start <= old_minute < day_end:
                        block = min(posts_per_day - 1, int((old_minute - day_start) / block_size))
                        occupied_blocks.add(block)
                generated_today = 0
                for block in range(posts_per_day):
                    if generated_today >= needed:
                        break
                    if block in occupied_blocks:
                        continue
                    block_start = int(round(day_start + block * block_size))
                    block_end = int(round(day_start + (block + 1) * block_size))
                    choices = []
                    for minute_of_day in range(block_start, block_end, grid_minutes):
                        hour, minute = divmod(minute_of_day, 60)
                        dt_et = datetime(et_date.year, et_date.month, et_date.day, hour, minute, tzinfo=ET_TZ)
                        dt_cn = dt_et.astimezone(CN_TZ)
                        if dt_cn <= now_cn:
                            continue
                        if max_dt is not None and dt_cn <= max_dt:
                            continue
                        if any(dt_cn == old for old in old_times):
                            continue
                        choices.append(dt_cn)
                    if choices:
                        chosen = random.choice(choices)
                        yield chosen
                        generated_today += 1
            et_date += timedelta(days=1)

    slot_gen = generate_slots()
    current_number = max_number
    remaining = pending_indices[:]
    planned = []
    skipped_cross_conflict = 0
    max_items = min(len(remaining), args.limit) if args.limit is not None else len(remaining)

    while remaining and len(planned) < max_items:
        try:
            slot_cn = next(slot_gen)
        except StopIteration:
            print("可用排期时段已耗尽，剩余视频暂未安排。")
            break
        slot_et_date = slot_cn.astimezone(ET_TZ).date()
        eligible = [
            idx for idx in remaining
            if slot_et_date not in cross_dates_by_id.get(safe_str(df.loc[idx, "tiktok本地标识"]), set())
        ]
        if not eligible:
            skipped_cross_conflict += 1
            continue
        different_theme = [idx for idx in eligible if safe_str(df.loc[idx, "主题英文名"]) != last_theme]
        candidates = different_theme or eligible
        chosen_idx = random.choice(candidates)
        current_number += 1
        schedule_value = f"{current_number:03d}-{slot_cn.strftime('%Y-%m-%d %H:%M')}"
        df.at[chosen_idx, schedule_col] = schedule_value
        local_id = safe_str(df.loc[chosen_idx, "tiktok本地标识"])
        theme = safe_str(df.loc[chosen_idx, "主题英文名"])
        planned.append((chosen_idx, schedule_value, local_id, theme))
        last_theme = theme
        remaining.remove(chosen_idx)
        print(f"排期 {schedule_value} -> {theme} | {local_id} | CSV 数据行 {chosen_idx + 2}")

    if skipped_cross_conflict:
        print(f"因同一视频已在其他平台同一美东日期排期，跳过时段：{skipped_cross_conflict} 个。")
    if not planned:
        print("没有生成新排期，CSV 未修改。")
        return 0
    if args.dry_run:
        print("[dry-run] 仅预览；没有创建备份，也没有修改 CSV。")
        return 0

    stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    backup_file = os.path.join(SCRIPT_DIR, f"videos_master.before_{platform.lower()}_schedule_{stamp}.csv.bak")
    temp_file = CSV_FILE + f".{platform.lower()}_schedule.tmp"
    try:
        shutil.copy2(CSV_FILE, backup_file)
        end_cols = [schedule_col, status_col]
        other_cols = [col for col in df.columns if col not in end_cols]
        output_df = df[other_cols + end_cols]
        output_df.to_csv(temp_file, index=False, encoding="utf-8-sig", lineterminator="\n")
        os.replace(temp_file, CSV_FILE)
    except Exception as exc:
        if os.path.exists(temp_file):
            try:
                os.remove(temp_file)
            except OSError:
                pass
        print(f"保存失败：{exc}")
        print("请检查 CSV 是否被 Excel 等程序占用；请勿重复运行，先核对 CSV。")
        return 1

    try:
        saved = pd.read_csv(CSV_FILE, encoding="utf-8-sig", dtype=str, keep_default_na=False)
        if len(saved) != len(df):
            raise RuntimeError(f"行数不一致：预期 {len(df)}，实际 {len(saved)}")
        for idx, schedule_value, _local_id, _theme in planned:
            actual = safe_str(saved.at[idx, schedule_col])
            if actual != schedule_value:
                raise RuntimeError(f"CSV 第 {idx + 2} 行排期回读不一致：{actual!r} != {schedule_value!r}")
    except Exception as exc:
        print(f"⚠️ 排期已保存，但回读核验未通过：{exc}")
        print("请先检查 CSV，不要重复运行造成重复排期。")
        return 1

    print(f"========== {platform} 排期完成 ==========")
    print(f"本次新增排期：{len(planned)} 行；当前最大编号：{current_number:03d}")
    print(f"CSV 备份：{backup_file}")
    print(f"已写入并回读核验：{CSV_FILE}")
    print("其他平台的排期与发布状态字段未被主动修改。")
    return 0
