# -*- coding: utf-8 -*-
"""
05 Buffer队列调度上传模块（支持 Pinterest + X + Bluesky）
从CSV筛选可发布的行，分别补充三个平台的Buffer队列（各保持9条）
断点续传：对应平台的发布状态为 已进队列 则跳过
"""

import os
import csv
import json
import time
import random
import argparse
import unicodedata

import requests


# ============ 配置 ============

BASE_DIR = r"E:\亚马逊\KDP营销部门"
CSV_PATH = os.path.join(BASE_DIR, "books_master.csv")
BOARD_MAP_PATH = os.path.join(BASE_DIR, "pinterest_boards.json")

BUFFER_API_KEY = "8PcTei8Q27l0ANMet0K3OiwDMFEtRWGtorPojIlVj48"
BUFFER_ENDPOINT = "https://api.buffer.com"

TARGET_QUEUE_SIZE = 9
MAX_RETRY = 3
RETRY_DELAYS = [2, 5, 10]

# X：不直链，引导到主页 bio 链接，避免链接计费与额外风控
TWITTER_CTA = "👉 Link in bio to get your copy!"
# Bluesky：直链放在正文，因为图片和 linkAttachment 互斥，这里选择保留图片
BLUESKY_CTA = "👉 Get your copy:"

# X 的硬约束：280 加权字符
X_WEIGHTED_LIMIT = 280
# Bluesky 的硬约束：300 graphemes
BLUESKY_GRAPHEME_LIMIT = 300

# X 上描述截断长度（普通字符，粗体已弃用）
# 实测 80 时加权字符已达 261/280，收紧到 60 留安全边际
X_TITLE_MAX = 50
X_DESC_MAX = 60
# Bluesky 上描述截断长度（给 Amazon 长链接留预算）
BLUESKY_DESC_MAX = 60

NEW_COLUMNS = ["s1发布状态", "s1x发布状态", "s1bs发布状态"]


# ============ 工具函数 ============

def normalize_board_name(s):
    """图板名规范化：去首尾空格、全角空格，转小写"""
    if not s:
        return ""
    s = s.replace("\u3000", " ").strip().lower()
    return s


def to_unicode_bold(text):
    """把普通字母转成 Unicode 粗体（仅 Pinterest 等平台使用；X 上禁用）"""
    bold_map = {
        'A': '𝗔', 'B': '𝗕', 'C': '𝗖', 'D': '𝗗', 'E': '𝗘', 'F': '𝗙', 'G': '𝗚',
        'H': '𝗛', 'I': '𝗜', 'J': '𝗝', 'K': '𝗞', 'L': '𝗟', 'M': '𝗠', 'N': '𝗡',
        'O': '𝗢', 'P': '𝗣', 'Q': '𝗤', 'R': '𝗥', 'S': '𝗦', 'T': '𝗧', 'U': '𝗨',
        'V': '𝗩', 'W': '𝗪', 'X': '𝗫', 'Y': '𝗬', 'Z': '𝗭',
        'a': '𝗮', 'b': '𝗯', 'c': '𝗰', 'd': '𝗱', 'e': '𝗲', 'f': '𝗳', 'g': '𝗴',
        'h': '𝗵', 'i': '𝗶', 'j': '𝗷', 'k': '𝗸', 'l': '𝗹', 'm': '𝗺', 'n': '𝗻',
        'o': '𝗼', 'p': '𝗽', 'q': '𝗾', 'r': '𝗿', 's': '𝘀', 't': '𝘁', 'u': '𝘂',
        'v': '𝘃', 'w': '𝘄', 'x': '𝘅', 'y': '𝘆', 'z': '𝘇',
    }
    return ''.join(bold_map.get(c, c) for c in text)


def count_x_weighted(text):
    """
    粗粒度模拟 X 的加权字符计数：
    - 拉丁/数字/常见标点：权重 1
    - 其他 Unicode（CJK、emoji、数学粗体等）：权重 2
    - URL：统一按 23 计
    这不是 twitter-text 的精确实现，但足以在发帖前拦住明显超限。
    """
    import re
    url_pattern = re.compile(r'https?://\S+')
    urls = url_pattern.findall(text)
    text_without_url = url_pattern.sub('', text)

    weight = 0
    for ch in text_without_url:
        o = ord(ch)
        if (0x0020 <= o <= 0x007E or
            0x00A0 <= o <= 0x00FF or
            0x2000 <= o <= 0x206F or
            0x20A0 <= o <= 0x20CF):
            weight += 1
        else:
            weight += 2

    weight += len(urls) * 23
    return weight


def count_bluesky_graphemes(text):
    """
    粗粒度 grapheme 计数。Bluesky 的 300 限制按 grapheme 计，
    Python 的 len() 按 code point 计，会高估（例如 emoji ZWJ 序列）。
    这里用 unicodedata 做近似：组合字符不单独计数。
    """
    count = 0
    for ch in text:
        if unicodedata.combining(ch):
            continue
        count += 1
    return count


def truncate_text(text, max_len):
    """按 code point 截断，保留省略号"""
    text = (text or "").strip()
    if len(text) <= max_len:
        return text
    return text[:max_len].rstrip() + "..."


# ============ IO ============

def read_csv(path):
    if not os.path.exists(path):
        return []
    with open(path, "r", newline="", encoding="utf-8-sig") as f:
        return [dict(row) for row in csv.DictReader(f)]


def write_csv_atomic(path, rows, columns):
    tmp = path + ".tmp"
    with open(tmp, "w", newline="", encoding="utf-8-sig") as f:
        writer = csv.DictWriter(f, fieldnames=columns, extrasaction="ignore")
        writer.writeheader()
        for row in rows:
            writer.writerow({c: row.get(c, "") for c in columns})
    try:
        os.replace(tmp, path)
    except PermissionError:
        print(f"[错误] 无法写入 {path}，请确认文件未被其他程序占用")
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass
        raise


# ============ Buffer API 通用 ============

def buffer_graphql(query, variables=None):
    payload = {"query": query}
    if variables:
        payload["variables"] = variables

    headers = {
        "Content-Type": "application/json",
        "Authorization": f"Bearer {BUFFER_API_KEY}",
    }

    last_err = None
    for attempt in range(MAX_RETRY):
        try:
            resp = requests.post(
                BUFFER_ENDPOINT,
                headers=headers,
                json=payload,
                timeout=30,
            )
            resp.raise_for_status()
            data = resp.json()
            if "errors" in data:
                raise RuntimeError(f"GraphQL 错误: {data['errors']}")
            return data.get("data")

        except requests.exceptions.RequestException as e:
            last_err = str(e)
            if attempt < MAX_RETRY - 1:
                time.sleep(RETRY_DELAYS[attempt])
                continue
            raise RuntimeError(f"API 请求失败: {last_err}")

    raise RuntimeError(f"API 请求重试次数用尽: {last_err}")


def get_organization_id():
    query = """
    query GetOrganizations {
      account {
        organizations { id name }
      }
    }
    """
    data = buffer_graphql(query)
    orgs = data.get("account", {}).get("organizations", [])
    if not orgs:
        raise RuntimeError("未找到任何组织")
    return orgs[0]["id"]


def get_channels(org_id):
    """获取所有频道"""
    query = """
    query GetChannels($orgId: OrganizationId!) {
      channels(input: { organizationId: $orgId }) {
        id
        name
        service
      }
    }
    """
    data = buffer_graphql(query, {"orgId": org_id})
    return data.get("channels", [])


def get_channel_id(org_id, service_name):
    """
    先精确匹配，再子串匹配。
    子串匹配时打印实际命中的 service 名，便于确认没有误配到复合名称。
    """
    channels = get_channels(org_id)
    target = service_name.lower().replace("_", "").replace("-", "")

    # 精确匹配
    for ch in channels:
        svc = ch.get("service", "").lower().replace("_", "").replace("-", "")
        if svc == target:
            return ch["id"]

    # 子串匹配（兼容 "X (Twitter)" 这类展示名）
    for ch in channels:
        svc_raw = ch.get("service", "")
        svc = svc_raw.lower().replace("_", "").replace("-", "")
        if target in svc:
            print(f"[频道匹配] '{service_name}' 通过子串命中: '{svc_raw}' (channelId={ch['id']})")
            return ch["id"]

    raise RuntimeError(f"未找到 {service_name} 频道")


def get_scheduled_count(org_id, channel_id):
    query = """
    query GetScheduledPosts($orgId: OrganizationId!, $channelId: ChannelId!) {
      posts(
        input: {
          organizationId: $orgId
          filter: { status: [scheduled], channelIds: [$channelId] }
        }
      ) {
        edges { node { id text } }
      }
    }
    """
    data = buffer_graphql(query, {"orgId": org_id, "channelId": channel_id})
    return len(data.get("posts", {}).get("edges", []))


# ============ Pinterest 专用 ============

def get_pinterest_boards(channel_id):
    query = """
    query GetChannelWithSubprofiles($channelId: ChannelId!) {
      channel(input: { id: $channelId }) {
        metadata {
          ... on PinterestMetadata {
            boards { name serviceId }
          }
        }
      }
    }
    """
    data = buffer_graphql(query, {"channelId": channel_id})
    boards = data.get("channel", {}).get("metadata", {}).get("boards", [])
    return {b["name"]: b["serviceId"] for b in boards if b.get("name") and b.get("serviceId")}


def load_board_map():
    if not os.path.exists(BOARD_MAP_PATH):
        return {}
    with open(BOARD_MAP_PATH, "r", encoding="utf-8") as f:
        return json.load(f)


def save_board_map(board_map):
    with open(BOARD_MAP_PATH, "w", encoding="utf-8") as f:
        json.dump(board_map, f, ensure_ascii=False, indent=2)


def update_board_map():
    print("[图板] 正在获取 Buffer 中的图板列表 ...")
    org_id = get_organization_id()
    channel_id = get_channel_id(org_id, "pinterest")
    remote_boards = get_pinterest_boards(channel_id)
    print(f"[图板] Buffer 中有 {len(remote_boards)} 个图板")

    local_boards = load_board_map()
    if not local_boards:
        local_boards = remote_boards
        save_board_map(remote_boards)
        print(f"[图板] 首次保存 {len(remote_boards)} 个图板映射")
    else:
        added = []
        for name, sid in remote_boards.items():
            if name not in local_boards:
                local_boards[name] = sid
                added.append(name)
        if added:
            save_board_map(local_boards)
            print(f"[图板] 新增 {len(added)} 个图板: {added}")
        else:
            print("[图板] 无新增图板")

    return local_boards, channel_id


# ============ 创建帖子 ============

def create_pinterest_post(channel_id, board_service_id, title, text, url, image_url):
    query = """
    mutation CreatePost($input: CreatePostInput!) {
      createPost(input: $input) {
        ... on PostActionSuccess { post { id } }
        ... on MutationError { message }
      }
    }
    """
    variables = {
        "input": {
            "channelId": channel_id,
            "text": text,
            "schedulingType": "automatic",
            "mode": "addToQueue",
            "assets": [{"image": {"url": image_url}}],
            "metadata": {
                "pinterest": {
                    "title": title,
                    "url": url,
                    "boardServiceId": board_service_id,
                }
            },
        }
    }
    data = buffer_graphql(query, variables)
    result = data.get("createPost", {})
    if "message" in result:
        raise RuntimeError(f"创建失败: {result['message']}")
    post_id = result.get("post", {}).get("id")
    if not post_id:
        raise RuntimeError(f"创建返回异常: {result}")
    return post_id


def build_twitter_caption(title, text, hashtags):
    """
    X 上完全不用粗体。标题超长时截断，描述固定截断到 X_DESC_MAX。
    不传 metadata.twitter，Buffer 对 X 纯图文帖不需要额外 metadata。
    """
    title = (title or "").strip()
    if len(title) > X_TITLE_MAX:
        title = truncate_text(title, X_TITLE_MAX)

    short_desc = truncate_text(text, X_DESC_MAX)
    tags = (hashtags or "").strip()

    parts = [title, short_desc, TWITTER_CTA]
    if tags:
        parts.append(tags)

    return "\n\n".join(p for p in parts if p)


def create_twitter_post(channel_id, title, text, image_url, hashtags, dry_run=False):
    """X (Twitter)：无直链、无粗体、不传 twitter metadata 的保守结构"""
    caption = build_twitter_caption(title, text, hashtags)
    weighted = count_x_weighted(caption)

    if weighted > X_WEIGHTED_LIMIT:
        raise RuntimeError(
            f"X 加权字符超限: {weighted} > {X_WEIGHTED_LIMIT}，"
            f"请缩短标题或描述。caption 预览: {caption!r}"
        )

    print(f"[X 预检] 加权字符 {weighted}/{X_WEIGHTED_LIMIT}")

    if dry_run:
        print(f"[X dry-run] 不提交，caption:\n{caption}\n")
        return "dry-run-no-post"

    query = """
    mutation CreatePost($input: CreatePostInput!) {
      createPost(input: $input) {
        ... on PostActionSuccess { post { id } }
        ... on MutationError { message }
      }
    }
    """
    variables = {
        "input": {
            "channelId": channel_id,
            "text": caption,
            "schedulingType": "automatic",
            "mode": "addToQueue",
            "assets": [{"image": {"url": image_url}}],
        }
    }
    data = buffer_graphql(query, variables)
    result = data.get("createPost", {})
    if "message" in result:
        raise RuntimeError(f"创建失败: {result['message']}")
    post_id = result.get("post", {}).get("id")
    if not post_id:
        raise RuntimeError(f"创建返回异常: {result}")
    return post_id


def build_bluesky_caption(title, text, book_url, hashtags):
    """
    Bluesky 保留图片，链接放正文。
    metadata.bluesky 的 linkAttachment 与 assets 互斥，且 BlueskyPostMetadataInput
    不接受 type 字段，因此本函数产出的 caption 是唯一需要构造的内容。
    """
    title = (title or "").strip()
    if len(title) > 60:
        title = truncate_text(title, 60)
    bold_title = to_unicode_bold(title)

    short_desc = truncate_text(text, BLUESKY_DESC_MAX)
    tags = (hashtags or "").strip()

    parts = [bold_title, short_desc, f"{BLUESKY_CTA} {book_url}"]
    if tags:
        parts.append(tags)

    return "\n\n".join(p for p in parts if p)


def create_bluesky_post(channel_id, title, text, image_url, book_url, hashtags, alt_text, dry_run=False):
    """
    Bluesky：必须传 alt 文本。链接放正文，不传 metadata（BlueskyPostMetadataInput
    不接受 type 字段，且 linkAttachment 与 assets 互斥）。
    """
    caption = build_bluesky_caption(title, text, book_url, hashtags)
    graphemes = count_bluesky_graphemes(caption)

    if graphemes > BLUESKY_GRAPHEME_LIMIT:
        raise RuntimeError(
            f"Bluesky grapheme 超限: {graphemes} > {BLUESKY_GRAPHEME_LIMIT}，"
            f"请缩短描述或使用短链。caption 预览: {caption!r}"
        )

    alt_text = (alt_text or "").strip()
    if not alt_text:
        raise RuntimeError("Bluesky 图片必须有 alt 文本，但 s1替代文本 为空")

    print(f"[Bluesky 预检] graphemes {graphemes}/{BLUESKY_GRAPHEME_LIMIT}, alt 长度 {len(alt_text)}")

    if dry_run:
        print(f"[Bluesky dry-run] 不提交，caption:\n{caption}\n")
        return "dry-run-no-post"

    query = """
    mutation CreatePost($input: CreatePostInput!) {
      createPost(input: $input) {
        ... on PostActionSuccess { post { id } }
        ... on MutationError { message }
      }
    }
    """
    variables = {
        "input": {
            "channelId": channel_id,
            "text": caption,
            "schedulingType": "automatic",
            "mode": "addToQueue",
            "assets": [
                {
                    "image": {
                        "url": image_url,
                        "metadata": {"altText": alt_text},
                    }
                }
            ],
            # 注意：不传 metadata。BlueskyPostMetadataInput 不接受 type 字段，
            # 且 linkAttachment 与 assets 互斥，这里保留图片，链接放在正文。
        }
    }
    data = buffer_graphql(query, variables)
    result = data.get("createPost", {})
    if "message" in result:
        raise RuntimeError(f"创建失败: {result['message']}")
    post_id = result.get("post", {}).get("id")
    if not post_id:
        raise RuntimeError(f"创建返回异常: {result}")
    return post_id


# ============ 候选池构建 ============

def build_candidates(rows, platform):
    candidates = []
    status_col_map = {
        "pinterest": "s1发布状态",
        "twitter": "s1x发布状态",
        "bluesky": "s1bs发布状态",
    }
    status_col = status_col_map.get(platform)

    for row in rows:
        if not (row.get("s1图片URL") or "").strip():
            continue
        if (row.get("s1上传状态") or "").strip() != "上传成功":
            continue
        if not (row.get("s1文案标题") or "").strip():
            continue
        if not (row.get("s1文案描述") or "").strip():
            continue
        if (row.get("s1文案状态") or "").strip() != "生成成功":
            continue
        if (row.get(status_col) or "").strip() == "已进队列":
            continue
        candidates.append(row)

    return candidates


# ============ 主逻辑 ============

def parse_args():
    p = argparse.ArgumentParser(description="05 Buffer调度模块（Pinterest + X + Bluesky）")
    p.add_argument("--dry-run", action="store_true",
                   help="构造 caption、获取频道、打印长度，但不执行 createPost")
    p.add_argument("--limit", type=int, default=None, help="每个平台本次最多补充 N 条（调试用）")
    p.add_argument("--platform", choices=["pinterest", "twitter", "bluesky", "all"], default="all",
                   help="只处理指定平台")
    return p.parse_args()


def main():
    args = parse_args()

    rows = read_csv(CSV_PATH)
    if not rows:
        print(f"[错误] CSV 为空或不存在: {CSV_PATH}")
        return
    print(f"[读取] CSV: {len(rows)} 行")

    columns = list(rows[0].keys())
    for col in NEW_COLUMNS:
        if col not in columns:
            columns.append(col)

    try:
        org_id = get_organization_id()
    except Exception as e:
        print(f"[错误] 获取组织失败: {e}")
        return

    # ---- Pinterest ----
    if args.platform in ("pinterest", "all"):
        try:
            board_map, pin_channel_id = update_board_map()
            board_map_norm = {normalize_board_name(k): (k, v) for k, v in board_map.items()}
        except Exception as e:
            print(f"[错误] 获取 Pinterest 图板失败: {e}")
            pin_channel_id = None

        if pin_channel_id:
            try:
                pin_current = get_scheduled_count(org_id, pin_channel_id)
                print(f"[Pinterest] 当前 scheduled: {pin_current} 条")
                pin_need = TARGET_QUEUE_SIZE - pin_current
                if pin_need > 0:
                    if args.limit is not None:
                        pin_need = min(pin_need, args.limit)
                    print(f"[Pinterest] 需要补充: {pin_need} 条")

                    candidates = build_candidates(rows, "pinterest")
                    valid = []
                    for r in candidates:
                        board_name = (r.get("图板名") or "").strip()
                        key = normalize_board_name(board_name)
                        if key not in board_map_norm:
                            print(f"[Pinterest 跳过] {r.get('ASIN')} 图板名 '{board_name}' 未找到")
                            continue
                        r["_board_service_id"] = board_map_norm[key][1]
                        valid.append(r)

                    if valid:
                        pick = min(pin_need, len(valid))
                        selected = random.sample(valid, pick)
                        print(f"[Pinterest] 随机选中 {pick} 条")
                        for row in selected:
                            asin = row.get("ASIN", "")
                            try:
                                if args.dry_run:
                                    print(f"[Pinterest dry-run] 跳过提交 {asin}")
                                else:
                                    post_id = create_pinterest_post(
                                        pin_channel_id,
                                        row["_board_service_id"],
                                        (row.get("s1文案标题") or "").strip(),
                                        (row.get("s1文案描述") or "").strip(),
                                        (row.get("商品链接") or "").strip(),
                                        (row.get("s1图片URL") or "").strip(),
                                    )
                                    row["s1发布状态"] = "已进队列"
                                    write_csv_atomic(CSV_PATH, rows, columns)
                                    print(f"[Pinterest 成功] {asin} -> {post_id}")
                            except Exception as e:
                                if not args.dry_run:
                                    row["s1发布状态"] = "发布失败"
                                print(f"[Pinterest 失败] {asin} -> {e}")
                            time.sleep(1.5)
                else:
                    print("[Pinterest] 队列已满，无需补充")
            except Exception as e:
                print(f"[错误] Pinterest 流程异常: {e}")

    # ---- X (Twitter) ----
    if args.platform in ("twitter", "all"):
        try:
            tx_channel_id = get_channel_id(org_id, "twitter")
        except Exception as e:
            print(f"[错误] 获取 X (Twitter) 频道失败: {e}")
            tx_channel_id = None

        if tx_channel_id:
            try:
                tx_current = get_scheduled_count(org_id, tx_channel_id)
                print(f"[X] 当前 scheduled: {tx_current} 条")
                tx_need = TARGET_QUEUE_SIZE - tx_current
                if tx_need > 0:
                    if args.limit is not None:
                        tx_need = min(tx_need, args.limit)
                    print(f"[X] 需要补充: {tx_need} 条")

                    candidates = build_candidates(rows, "twitter")
                    if candidates:
                        pick = min(tx_need, len(candidates))
                        selected = random.sample(candidates, pick)
                        print(f"[X] 随机选中 {pick} 条")
                        for row in selected:
                            asin = row.get("ASIN", "")
                            try:
                                post_id = create_twitter_post(
                                    tx_channel_id,
                                    (row.get("s1文案标题") or "").strip(),
                                    (row.get("s1文案描述") or "").strip(),
                                    (row.get("s1图片URL") or "").strip(),
                                    (row.get("s1话题标签") or "").strip(),
                                    dry_run=args.dry_run,
                                )
                                if not args.dry_run:
                                    row["s1x发布状态"] = "已进队列"
                                    write_csv_atomic(CSV_PATH, rows, columns)
                                    print(f"[X 成功] {asin} -> {post_id}")
                            except Exception as e:
                                if not args.dry_run:
                                    row["s1x发布状态"] = "发布失败"
                                print(f"[X 失败] {asin} -> {e}")
                            time.sleep(1.5)
                else:
                    print("[X] 队列已满，无需补充")
            except Exception as e:
                print(f"[错误] X 流程异常: {e}")

    # ---- Bluesky ----
    if args.platform in ("bluesky", "all"):
        try:
            bs_channel_id = get_channel_id(org_id, "bluesky")
        except Exception as e:
            print(f"[错误] 获取 Bluesky 频道失败: {e}")
            bs_channel_id = None

        if bs_channel_id:
            try:
                bs_current = get_scheduled_count(org_id, bs_channel_id)
                print(f"[Bluesky] 当前 scheduled: {bs_current} 条")
                bs_need = TARGET_QUEUE_SIZE - bs_current
                if bs_need > 0:
                    if args.limit is not None:
                        bs_need = min(bs_need, args.limit)
                    print(f"[Bluesky] 需要补充: {bs_need} 条")

                    candidates = build_candidates(rows, "bluesky")
                    if candidates:
                        pick = min(bs_need, len(candidates))
                        selected = random.sample(candidates, pick)
                        print(f"[Bluesky] 随机选中 {pick} 条")
                        for row in selected:
                            asin = row.get("ASIN", "")
                            try:
                                post_id = create_bluesky_post(
                                    bs_channel_id,
                                    (row.get("s1文案标题") or "").strip(),
                                    (row.get("s1文案描述") or "").strip(),
                                    (row.get("s1图片URL") or "").strip(),
                                    (row.get("商品链接") or "").strip(),
                                    (row.get("s1话题标签") or "").strip(),
                                    (row.get("s1替代文本") or "").strip(),
                                    dry_run=args.dry_run,
                                )
                                if not args.dry_run:
                                    row["s1bs发布状态"] = "已进队列"
                                    write_csv_atomic(CSV_PATH, rows, columns)
                                    print(f"[Bluesky 成功] {asin} -> {post_id}")
                            except Exception as e:
                                if not args.dry_run:
                                    row["s1bs发布状态"] = "发布失败"
                                print(f"[Bluesky 失败] {asin} -> {e}")
                            time.sleep(1.5)
                else:
                    print("[Bluesky] 队列已满，无需补充")
            except Exception as e:
                print(f"[错误] Bluesky 流程异常: {e}")

    if not args.dry_run:
        write_csv_atomic(CSV_PATH, rows, columns)
        print(f"[完成写入] {CSV_PATH}")
    else:
        print("[dry-run] 未写入 CSV，未执行任何 createPost")


if __name__ == "__main__":
    main()