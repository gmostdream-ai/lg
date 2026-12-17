# -*- coding: utf-8 -*-
"""Pinterest 视频 Pin 排期。

排期逻辑沿用 TikTok 排期程序：
- 只给渲染成功、ASIN 有效、已填写 Pin 图板名的记录排期；
- 只处理 pin排期 为空 且 pin发布状态不是“已排期”的记录；
- 已有排期永不覆盖；
- 随机打乱待排期记录，并尽量避免连续同主题；
- 沿用 TikTok 的美东发布时间窗口，最终写入中国时间（Asia/Shanghai）；
- 每个美东自然日安排 PINS_PER_DAY 条，分散在当天时间窗口内。
"""

import os
import re
import random
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

import pandas as pd

# CSV 与本脚本放在同一目录；无需命令行参数，直接运行即可。
SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
CSV_FILE = os.path.join(SCRIPT_DIR, 'videos_master.csv')

CN_TZ = ZoneInfo('Asia/Shanghai')
ET_TZ = ZoneInfo('America/New_York')

# 每天计划发布数量：以后要从 2 条改成 4 条，只修改这里。
PINS_PER_DAY = 2

# 保存时把 Pinterest 三列放到 CSV 末尾。
PIN_COLS = [
    'pin图板名',
    'pin排期',
    'pin发布状态',
]


def safe_str(v):
    if pd.isna(v):
        return ''
    s = str(v).strip()
    return '' if s.lower() == 'nan' else s


def parse_existing_schedule(value):
    """解析 001-2026-11-07 18:30 格式，时间部分按中国时区解释。"""
    value = safe_str(value)
    match = re.match(r'^(\d+)-(\d{4}-\d{2}-\d{2} \d{2}:\d{2})$', value)
    if not match:
        return None, None

    number = int(match.group(1))
    dt = datetime.strptime(match.group(2), '%Y-%m-%d %H:%M').replace(tzinfo=CN_TZ)
    return number, dt


def get_day_window(et_date):
    """沿用 TikTok 的美东时间窗口：工作日 17:00–21:00，周末 15:00–21:00。"""
    if et_date.weekday() in (5, 6):
        return 15 * 60, 21 * 60
    return 17 * 60, 21 * 60


def get_window_index(minute_of_day, day_start, day_end, per_day):
    """将已有发布时间映射到当天的分段窗口。"""
    total_minutes = day_end - day_start
    block_size = total_minutes / per_day
    if minute_of_day < day_start or minute_of_day >= day_end:
        return None
    return min(per_day - 1, int((minute_of_day - day_start) / block_size))


def generate_slots(start_et_date, now_cn, max_existing_dt, existing_by_et_date):
    """逐个美东日期生成 Pin 时段；每个时段转换为中国时间后写入 CSV。

    每天的时间窗口按 PINS_PER_DAY 均分，每个分段随机选一个 30 分钟刻度，
    避免一天的多条 Pin 挤在一起。已有排期占用对应分段，不重复安排。
    """
    if PINS_PER_DAY < 1:
        raise ValueError('PINS_PER_DAY 必须至少为 1')

    et_date = start_et_date
    while True:
        day_start, day_end = get_day_window(et_date)
        block_size = (day_end - day_start) / PINS_PER_DAY
        existing_times = existing_by_et_date.get(et_date, [])
        needed = max(0, PINS_PER_DAY - len(existing_times))

        if needed > 0:
            occupied_blocks = set()
            for existing_dt_cn in existing_times:
                existing_dt_et = existing_dt_cn.astimezone(ET_TZ)
                minute = existing_dt_et.hour * 60 + existing_dt_et.minute
                block_index = get_window_index(minute, day_start, day_end, PINS_PER_DAY)
                if block_index is not None:
                    occupied_blocks.add(block_index)

            generated_today = 0
            for block_index in range(PINS_PER_DAY):
                if generated_today >= needed:
                    break
                if block_index in occupied_blocks:
                    continue

                block_start = int(round(day_start + block_index * block_size))
                block_end = int(round(day_start + (block_index + 1) * block_size))
                candidates = []

                # # Pinterest 的时间选择器按整点/半点提供选项。
                # 向上对齐到下一个 :00 或 :30，再以 30 分钟步长生成候选。
                first_slot = ((block_start + 29) // 30) * 30
                for minute_of_day in range(first_slot, block_end, 30):
                    hour, minute = divmod(minute_of_day, 60)
                    dt_et = datetime(
                        et_date.year, et_date.month, et_date.day,
                        hour, minute, tzinfo=ET_TZ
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


def save_df(df):
    """保留其他列的原有顺序，只把 Pinterest 三列放到 CSV 末尾。"""
    existing_pin_cols = [col for col in PIN_COLS if col in df.columns]
    other_cols = [col for col in df.columns if col not in PIN_COLS]
    df = df[other_cols + existing_pin_cols]
    df.to_csv(CSV_FILE, index=False, encoding='utf-8-sig')
    print(f'已保存 {CSV_FILE}')


def main():
    if not os.path.exists(CSV_FILE):
        print(f'找不到 {CSV_FILE}')
        print('请将本脚本与 videos_master.csv 放在同一目录。')
        return

    df = pd.read_csv(CSV_FILE, encoding='utf-8-sig', dtype=object)

    # 清理 Unnamed 空列。
    unnamed_cols = [col for col in df.columns if str(col).startswith('Unnamed:')]
    if unnamed_cols:
        df = df.drop(columns=unnamed_cols)
        print(f'已清理 {len(unnamed_cols)} 个 Unnamed 列')

    required = [
        'ASIN',
        's1渲染状态',
        '主题英文名',
        'pin图板名',
        'pin排期',
        'pin发布状态',
    ]
    missing = [col for col in required if col not in df.columns]
    if missing:
        print(f'缺少必要列: {missing}')
        print('请先运行 Pin 图板写入程序，确认 Pinterest 四个字段已经存在。')
        return

    # 确保相关字段按字符串处理，避免 NaN 被写成文本。
    for col in PIN_COLS:
        if col not in df.columns:
            df[col] = ''
        df[col] = df[col].astype(object)

    # 有效行：ASIN 有效、视频渲染成功、且已经匹配到 Pin 图板。
    asin_valid = (
        df['ASIN'].notna()
        & (df['ASIN'].astype(str).str.strip() != '')
        & (df['ASIN'].astype(str).str.strip().str.lower() != 'nan')
    )
    render_ok = df['s1渲染状态'].apply(lambda value: safe_str(value) == '渲染成功')
    board_ok = df['pin图板名'].apply(lambda value: safe_str(value) != '')
    valid_mask = asin_valid & render_ok & board_ok

    # 解析全部已有 Pin 排期：保留已排期记录，并确定新排期接续位置。
    max_number = 0
    max_dt = None
    max_row_idx = None
    existing_by_et_date = {}
    existing_schedule_count = 0

    for idx, row in df.iterrows():
        number, dt_cn = parse_existing_schedule(row.get('pin排期'))
        if number is None or dt_cn is None:
            continue

        existing_schedule_count += 1
        max_number = max(max_number, number)
        et_date = dt_cn.astimezone(ET_TZ).date()
        existing_by_et_date.setdefault(et_date, []).append(dt_cn)

        if max_dt is None or dt_cn > max_dt:
            max_dt = dt_cn
            max_row_idx = idx

    # 待排期：有效行 + Pin 日期为空 + 尚未成功预约到 Pinterest 后台。
    # 已有日期即使状态暂时为空也不会被覆盖；状态为“已排期”的记录绝不重新进入候选。
    pending_mask = (
        valid_mask
        & df['pin排期'].apply(lambda value: safe_str(value) == '')
        & df['pin发布状态'].apply(lambda value: safe_str(value) != '已排期')
    )
    pending_indices = list(df[pending_mask].index)

    print(f'有效且已匹配图板的视频: {int(valid_mask.sum())} 行')
    print(f'已有有效 Pin 排期: {existing_schedule_count} 行')
    print(f'待新排期: {len(pending_indices)} 行')
    print(f'每天排期数量: {PINS_PER_DAY} 条')

    if not pending_indices:
        print('没有需要新排期的有效行。')
        return

    # 随机打乱待排期视频顺序，沿用 TikTok 的随机选取方式。
    random.shuffle(pending_indices)

    # 避免与已有最晚排期的视频连续同主题。
    last_theme = None
    if max_row_idx is not None:
        last_theme = safe_str(df.loc[max_row_idx, '主题英文名'])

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
        # 与 TikTok 一样：优先选择不同于上一条的主题；没有其他主题时再放宽。
        candidates = [
            idx for idx in remaining
            if safe_str(df.loc[idx, '主题英文名']) != last_theme
        ]
        if not candidates:
            candidates = remaining[:]

        chosen_idx = random.choice(candidates)

        try:
            slot_cn = next(slot_gen)
        except StopIteration:
            print('可用排期时段已耗尽，剩余视频暂未安排。')
            break

        current_number += 1
        schedule_value = f"{current_number:03d}-{slot_cn.strftime('%Y-%m-%d %H:%M')}"
        df.at[chosen_idx, 'pin排期'] = schedule_value

        last_theme = safe_str(df.loc[chosen_idx, '主题英文名'])
        remaining.remove(chosen_idx)
        assigned += 1

        print(
            f"排期 {schedule_value} -> "
            f"{safe_str(df.loc[chosen_idx, '主题英文名'])} | "
            f"{safe_str(df.loc[chosen_idx, '主标题'])[:60]}"
        )

    print(f'新排期 {assigned} 行，当前最大编号 {current_number}')
    save_df(df)


if __name__ == '__main__':
    main()
