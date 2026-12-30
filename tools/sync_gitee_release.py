#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把 GitHub Release（标题、说明、附件）同步到 Gitee 发行版。

为什么需要这个脚本
------------------
Gitee 的「仓库镜像」只同步 git 对象：分支、tag、commit。
Release 是平台侧的另一套数据（标题、说明、附件），镜像机制不会带过去。
所以发版后必须在 Gitee 上另外创建同名发行版并上传附件，只能走 Gitee API。

前置条件
--------
Gitee 私人令牌，scope 需包含 projects：
    https://gitee.com/profile/personal_access_tokens
令牌只放在 GitHub Actions Secret（GITEE_TOKEN）里，不要写进代码。

环境变量
--------
GITEE_TOKEN        必需，Gitee 私人令牌
GITHUB_TOKEN       可选，用于提高 GitHub API 速率限制
GITHUB_REPOSITORY  形如 owner/repo
GITEE_OWNER        缺省 gastation
GITEE_REPO         缺省取 GITHUB_REPOSITORY 的仓库名

用法
----
    python tools/sync_gitee_release.py              # 全部对一遍（增量且幂等）
    python tools/sync_gitee_release.py v0.2.18      # 只同步指定 tag
    python tools/sync_gitee_release.py --dry-run    # 只看差异，不写入任何东西

幂等性
------
已存在同名发行版就复用，已存在同名附件就跳过上传；重复执行不会产生重复数据。
Gitee 会自动为每个发行版附加 <tag>.zip / <tag>.tar.gz 源码包，这不算冲突。

附件配额
--------
Gitee 社区版有两条彼此独立的限制：

1. 单附件 100 MB —— 平台硬限制，超限就跳过并在说明里标注；
2. 单仓库附件总容量 1 GB —— 仓库级配额，历史附件会把它占满。

第 2 条曾表现为一句笼统的「文件大小已超出仓库附件配额：1 GB」，
看不出是历史附件挤占。现在上传前会先做**配额预检**（统计仓库已用附件量），
放不下时明确报「仓库附件配额不足，请先清理历史附件」并给出各项数值，
同时把放不下的附件在发行版说明里标注去向。

判定逻辑在零依赖纯模块 tools/gitee_quota/pure.py，单测：
    npm run verify:gitee-quota
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

# 配额判定逻辑放在零依赖纯模块里，便于穷举边界做单元测试
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from gitee_quota.pure import (  # noqa: E402
    GITEE_REPO_QUOTA,
    classify,
    describe_shortage,
    format_mb,
    remaining_quota,
    split_affordable,
)

GITEE_API = "https://gitee.com/api/v5"
GITHUB_API = "https://api.github.com"
TIMEOUT = 600

# 仓库附件配额占用缓存（一次同步只量一次）
_QUOTA_USAGE_CACHE = None

# 附件上传的 socket 超时单独放大：跨境链路上行很慢（实测美国 runner 到 Gitee 只有
# 约 25 KB/s，2.4 MB 就要 97 秒），60 MB 级别的文件必然超过 600 秒的写超时。
# 上传走的是 sendall()，超时作用于整个写入过程，不是每次分片。
UPLOAD_TIMEOUT = 3600


def log(msg: str = "") -> None:
    print(msg, flush=True)


def urlopen_retry(req, timeout: int = TIMEOUT, attempts: int = 3):
    """带重试的 urlopen。

    跨境链路上 api.github.com 偶尔会直接断开连接（RemoteDisconnected）或者超时，
    这类瞬时故障不该让整个同步任务崩掉——重试几次即可。
    """
    last = None
    for attempt in range(1, attempts + 1):
        try:
            return urllib.request.urlopen(req, timeout=timeout)
        except urllib.error.HTTPError as exc:
            # 4xx/5xx 里只有 5xx 和 429 值得重试
            if exc.code < 500 and exc.code != 429:
                raise
            last = exc
        except Exception as exc:  # noqa: BLE001
            last = exc
        if attempt < attempts:
            wait = 3 * attempt
            log(f"      请求失败（第 {attempt}/{attempts} 次，{wait}s 后重试）：{last}")
            time.sleep(wait)
    raise last if last else RuntimeError("请求失败")


class ApiError(RuntimeError):
    def __init__(self, status: int, body: str, url: str = ""):
        super().__init__(f"HTTP {status} {url}\n{body[:500]}")
        self.status = status
        self.body = body
        self.url = url


def http(method: str, url: str, headers=None, data: bytes | None = None):
    req = urllib.request.Request(url, data=data, method=method)
    for key, value in (headers or {}).items():
        req.add_header(key, value)
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", "replace")
        raise ApiError(exc.code, body, url) from None


def http_json(method: str, url: str, headers=None, payload=None):
    hdrs = {"Accept": "application/json", "User-Agent": "gitee-release-sync"}
    hdrs.update(headers or {})
    body = None
    if payload is not None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        hdrs["Content-Type"] = "application/json; charset=utf-8"
    status, raw = http(method, url, headers=hdrs, data=body)
    if not raw:
        return {}
    try:
        return json.loads(raw.decode("utf-8", "replace"))
    except json.JSONDecodeError:
        return {"_raw": raw.decode("utf-8", "replace")}


# --------------------------------------------------------------------------
# Gitee
# --------------------------------------------------------------------------

def gitee_auth(token: str) -> dict:
    """Gitee 支持两种带令牌的方式：请求头 Authorization / 查询参数 access_token。

    优先用请求头（令牌不会出现在 URL 和日志里），被拒时再回退到查询参数。
    """
    return {"Authorization": f"token {token}", "PRIVATE-TOKEN": token}


def gitee_call(method: str, path: str, token: str, *, params=None, payload=None,
               gitee_params: dict | None = None):
    url = f"{GITEE_API}{path}"
    query = dict(params or {})
    if gitee_params:
        query.update(gitee_params)
    if query:
        url = f"{url}?{urllib.parse.urlencode(query)}"
    try:
        return http_json(method, url, headers=gitee_auth(token), payload=payload)
    except ApiError as exc:
        if exc.status in (401, 403) and "access_token" not in query:
            return gitee_call(method, path, token, params=params, payload=payload,
                              gitee_params={"access_token": token, **(gitee_params or {})})
        raise


def gitee_release_list(owner: str, repo: str, token: str) -> list:
    data = gitee_call("GET", f"/repos/{owner}/{repo}/releases", token,
                       params={"per_page": 100, "page": 1})
    return data if isinstance(data, list) else []


def gitee_find_release(owner: str, repo: str, token: str, tag: str):
    for rel in gitee_release_list(owner, repo, token):
        if rel.get("tag_name") == tag:
            return rel
    return None


def gitee_create_release(owner: str, repo: str, token: str, *, tag: str, name: str,
                          body: str, target_commitish: str, prerelease: bool):
    payload = {
        "tag_name": tag,
        "name": name or tag,
        "body": body or "",
        "target_commitish": target_commitish,
        "prerelease": bool(prerelease),
    }
    return gitee_call("POST", f"/repos/{owner}/{repo}/releases", token, payload=payload)


def gitee_update_release(owner: str, repo: str, token: str, release_id, *, name: str,
                          body: str, prerelease: bool, tag: str = ""):
    """更新发行版说明。

    Gitee 的 PATCH 端点要求 tag_name 与 name 同时带上：
    缺 tag_name 报 "tag_name is missing"，缺 name 报 "name is missing"。
    """
    payload = {"name": name or "", "body": body or "", "prerelease": bool(prerelease)}
    if tag:
        payload["tag_name"] = tag
    return gitee_call("PATCH", f"/repos/{owner}/{repo}/releases/{release_id}", token,
                      payload=payload)


def gitee_asset_names(owner: str, repo: str, token: str, release_id) -> set:
    """取发行版下已存在的附件名集合。

    注意：Gitee 没有 /releases/{id}/assets 这个路径（返回 404），
    附件列表随发行版详情或发行版列表一起返回。
    """
    names = set()

    def collect(container) -> None:
        for item in (container or {}).get("assets", []) or []:
            if item.get("name"):
                names.add(item["name"])

    detail = gitee_call("GET", f"/repos/{owner}/{repo}/releases/{release_id}", token)
    collect(detail if isinstance(detail, dict) else {})
    if names:
        return names
    # 退路：从发行版列表里找对应 id
    for rel in gitee_release_list(owner, repo, token):
        if str(rel.get("id")) == str(release_id):
            collect(rel)
            break
    return names


def gitee_release_asset_details(owner: str, repo: str, token: str, release_id) -> list:
    """取发行版下附件的完整信息（含 size）。

    Gitee 的发行版详情里，assets 只有 name 与 browser_download_url，
    没有 size —— 但 ``GET /releases/{id}/attach_files`` 会返回带 size 的完整列表。
    配额统计必须靠这个端点，否则只能靠 HEAD 逐个探测（慢且脆）。
    """
    data = gitee_call("GET", f"/repos/{owner}/{repo}/releases/{release_id}/attach_files", token)
    return data if isinstance(data, list) else []


def gitee_repo_attachment_usage(owner: str, repo: str, token: str) -> int:
    """统计仓库当前已占用的附件字节数。

    口径：各发行版的 release 附件之和。
    Gitee 自动附加的源码包（<tag>.zip / <tag>.tar.gz）不计入 —— 实测不占配额。

    结果会在进程内缓存：一次同步要处理多个发行版，
    但配额只需在开始时量一次（每轮多处理一个版本只增加它自己的体积）。
    """
    global _QUOTA_USAGE_CACHE
    if _QUOTA_USAGE_CACHE is not None:
        return _QUOTA_USAGE_CACHE
    total = 0
    for rel in gitee_release_list(owner, repo, token):
        release_id = rel.get("id")
        if not release_id:
            continue
        try:
            assets = gitee_release_asset_details(owner, repo, token, release_id)
        except ApiError:
            # 单个发行版查不到不应让整次同步崩掉：按最保守口径继续
            log(f"    ! 读取发行版 {rel.get('tag_name')} 的附件列表失败，配额统计可能偏低")
            continue
        for asset in assets:
            total += int(asset.get("size") or 0)
    _QUOTA_USAGE_CACHE = total
    return total


class MultipartBody:
    """把「固定前缀 + 文件内容 + 固定后缀」拼成一个可流式读取的请求体。

    整块读进内存在几十 MB 的附件上既费内存又看不到进度，
    流式发送还能让上传中断后不必重新读一遍文件。
    """

    def __init__(self, prefix: bytes, path: str, suffix: bytes):
        self._prefix = prefix
        self._path = path
        self._suffix = suffix
        self._fh = None
        self._file_done = False
        self._done = False
        self.total = len(prefix) + os.path.getsize(path) + len(suffix)
        self.sent = 0

    def read(self, size: int = -1) -> bytes:
        if self._done:
            return b""
        if self._prefix:
            data = self._prefix
            self._prefix = b""
            self.sent += len(data)
            return data
        if not self._file_done:
            if self._fh is None:
                self._fh = open(self._path, "rb")
            data = self._fh.read(size if size and size > 0 else 1024 * 1024)
            if data:
                self.sent += len(data)
                return data
            # 文件读完：标记并关闭，后续只能走后缀，绝不能再打开文件
            self._file_done = True
            self._fh.close()
            self._fh = None
        if self._suffix:
            data = self._suffix
            self._suffix = b""
            self.sent += len(data)
            return data
        self._done = True
        return b""

    def close(self):
        if self._fh:
            self._fh.close()
            self._fh = None


def _progress_reporter(body: MultipartBody, label: str, stop: threading.Event,
                       every_mb: int = 10):
    """后台线程：定期打印上传进度。跨境链路上传很慢，没有进度日志等于瞎等。"""
    last = 0
    while not stop.wait(3):
        mb = body.sent // (1024 * 1024)
        if mb >= last + every_mb:
            last = mb - mb % every_mb
            pct = body.sent * 100.0 / body.total if body.total else 0
            log(f"      上传进度 {label}: {mb} MB / {body.total // 1024 // 1024} MB ({pct:.0f}%)")


def gitee_upload_asset(owner: str, repo: str, token: str, release_id, path: str,
                        filename: str, retries: int = 2):
    """multipart/form-data 上传，字段名是 file。

    端点是 /attach_files——/assets 这个路径在 Gitee 上不存在（404）。
    """
    boundary = uuid.uuid4().hex
    prefix = (f'--{boundary}\r\n'
              f'Content-Disposition: form-data; name="file"; filename="{filename}"\r\n'
              'Content-Type: application/octet-stream\r\n\r\n').encode("utf-8")
    suffix = f"\r\n--{boundary}--\r\n".encode()
    url = f"{GITEE_API}/repos/{owner}/{repo}/releases/{release_id}/attach_files"

    last_error = None
    for attempt in range(1, retries + 1):
        body = MultipartBody(prefix, path, suffix)
        headers = gitee_auth(token)
        headers["Content-Type"] = f"multipart/form-data; boundary={boundary}"
        headers["Content-Length"] = str(body.total)
        stop = threading.Event()
        watcher = threading.Thread(target=_progress_reporter,
                                   args=(body, filename, stop), daemon=True)
        watcher.start()
        try:
            req = urllib.request.Request(url, data=body, method="POST", headers=headers)
            with urllib.request.urlopen(req, timeout=UPLOAD_TIMEOUT) as resp:
                raw = resp.read()
            text = raw.decode("utf-8", "replace")
            try:
                result = json.loads(text)
            except json.JSONDecodeError:
                result = {"_raw": text}
            if isinstance(result, dict) and result.get("message") and not result.get("id"):
                raise ApiError(400, text, url)
            return result
        except Exception as exc:  # noqa: BLE001
            last_error = exc
            log(f"      上传失败（第 {attempt}/{retries} 次）：{exc}")
            if attempt < retries:
                time.sleep(5 * attempt)
        finally:
            stop.set()
            body.close()
    raise last_error if last_error else RuntimeError("附件上传失败")


# --------------------------------------------------------------------------
# GitHub
# --------------------------------------------------------------------------

def github_releases(repo: str, token: str) -> list:
    """取全部 Release。分页跟随 Link 头，直到取完。"""
    url = f"{GITHUB_API}/repos/{repo}/releases?per_page=100"
    headers = {"Accept": "application/vnd.github+json", "User-Agent": "gitee-release-sync"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    result = []
    while url:
        req = urllib.request.Request(url, headers=headers, method="GET")
        with urlopen_retry(req, timeout=TIMEOUT) as resp:
            raw = resp.read()
            link = resp.headers.get("Link", "")
        data = json.loads(raw.decode("utf-8", "replace"))
        if not isinstance(data, list):
            break
        result.extend(data)
        url = ""
        for part in link.split(","):
            if 'rel="next"' in part:
                url = part.split(";")[0].strip().strip("<>")
    return result


def github_download_asset(repo: str, asset: dict, dest: str, token: str) -> str:
    """下载 Release 附件。

    优先走 releases/assets/{id} API：它落在 api.github.com 上，最稳；
    某些 runner 上 releases/download 的跳转域名解析会失败，所以保留 browser_download_url 作兜底。

    没有 token 时（公开仓库），API 端点会返回 200 + JSON 元数据而不是二进制，
    所以每次下载后都核对字节数，对不上就当这次失败，换下一个地址重试。
    """
    headers = {"Accept": "application/octet-stream", "User-Agent": "gitee-release-sync"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    attempts = []
    asset_id = asset.get("id")
    if asset_id:
        attempts.append(f"{GITHUB_API}/repos/{repo}/releases/assets/{asset_id}")
    if asset.get("browser_download_url"):
        attempts.append(asset["browser_download_url"])
    expected = asset.get("size")
    last = None
    for url in attempts:
        try:
            req = urllib.request.Request(url, headers=headers, method="GET")
            with urlopen_retry(req, timeout=TIMEOUT) as resp, open(dest, "wb") as out:
                shutil.copyfileobj(resp, out)
            if expected:
                actual = os.path.getsize(dest)
                if actual != int(expected):
                    raise IOError(f"下载内容大小不符：期望 {expected} 实际 {actual}")
            return url
        except Exception as exc:  # noqa: BLE001
            last = exc
            log(f"      下载失败 {url} -> {exc}")
    raise last if last else RuntimeError("没有可用的下载地址")


def rewrite_body(body: str, gh_repo: str, ge_repo: str) -> str:
    """把说明里的 GitHub 下载/仓库链接换成 Gitee 对应链接。"""
    if not body:
        return ""
    gh_owner = gh_repo.split("/")[0]
    ge_owner = ge_repo.split("/")[0]
    body = body.replace(f"https://github.com/{gh_repo}/releases/download/",
                        f"https://gitee.com/{ge_repo}/releases/download/")
    body = body.replace(f"https://github.com/{gh_repo}/", f"https://gitee.com/{ge_repo}/")
    body = body.replace(f"https://github.com/{gh_owner}/", f"https://gitee.com/{ge_owner}/")
    return body


GITEE_MAX_ASSET = 100 * 1024 * 1024  # Gitee 单附件上限 100 MB

# 已从 Gitee 移除的历史发行版。
#
# 背景：Gitee 单仓库附件总容量只有 1 GB，而每版三个附件约 150-159 MB，
# 六个版本就把配额吃光。2026-12-30 按「C+A」方案清理，删除了 beta.23~27，
# 只保留 beta.28（最新）与 beta.22（次新），腾出 765.6 MB。
#
# 这个清单必须声明在这里：发行版说明是**每次同步用 GitHub 原文重建**的，
# 手工在 Gitee 页面加的段落会在下次同步时被覆盖掉。
# 声明后由 build_removed_note() 每次重新生成，保证说明里的
# 「旧版本请从 GitHub 下载」指引不会消失。
GITEE_REMOVED_TAGS = [
    "mf-v1.0.0-beta.23",
    "mf-v1.0.0-beta.24",
    "mf-v1.0.0-beta.25",
    "mf-v1.0.0-beta.26",
    "mf-v1.0.0-beta.27",
]


def build_removed_note(gh_repo: str, removed: list) -> str:
    """已从本站移除的历史版本指引。

    与 build_skip_note 的区别：那是「单个附件因单文件 100 MB 上限没传」，
    这是「整个版本因仓库附件总配额被清理」。后者必须让用户知道
    去哪里找那个版本。
    """
    if not removed:
        return ""
    lines = [
        "> ⚠️ 历史版本已从本站移除：受 Gitee 仓库附件总容量（1 GB）限制，",
        "> %s 的附件未能保留，请从 GitHub 下载："
        % "、".join(t.replace("mf-v", "") for t in removed),
        "",
    ]
    for tag in removed:
        lines.append(f"> - [{tag}](https://github.com/{gh_repo}/releases/tag/{tag})")
    lines.append("")
    lines.append("> 本站仅保留最近版本的附件；完整发行版始终以 GitHub 为准。")
    return "\n".join(lines)


def build_skip_note(gh_repo: str, tag: str, skipped: list) -> str:
    """附件超限被跳过时，在发行版说明里补一段指路。"""
    if not skipped:
        return ""
    lines = [
        "> ⚠️ 以下附件超过 Gitee 单文件 100 MB 限制，未同步到本站，请从 GitHub 下载：",
        "",
    ]
    for name in skipped:
        lines.append(f"> - [{name}](https://github.com/{gh_repo}/releases/download/{tag}/{name})")
    lines.append("")
    lines.append(f"> 完整发行版：https://github.com/{gh_repo}/releases/tag/{tag}")
    return "\n".join(lines)


def build_quota_note(gh_repo: str, tag: str, skipped: list) -> str:
    """附件因**仓库附件总配额**放不下时，在发行版说明里补一段指路。

    与 build_skip_note 的区别：那是「单文件超过 100 MB」，
    这是「仓库 1 GB 配额被历史附件占满」。措辞必须点明后者，
    否则用户会以为是附件损坏或漏传。
    """
    if not skipped:
        return ""
    lines = [
        "> ⚠️ 以下附件因 Gitee 仓库附件总配额（1 GB）已满而未能同步，请从 GitHub 下载：",
        "",
    ]
    for name in skipped:
        lines.append(f"> - [{name}](https://github.com/{gh_repo}/releases/download/{tag}/{name})")
    lines.append("")
    lines.append(f"> 完整发行版：https://github.com/{gh_repo}/releases/tag/{tag}")
    return "\n".join(lines)


# --------------------------------------------------------------------------

def sync_one(gh_repo, ge_repo, token, gh_token, rel, dry_run, workdir) -> bool:
    tag = rel.get("tag_name")
    owner, repo = ge_repo.split("/", 1)
    log(f"--- {tag} ---")

    global _QUOTA_USAGE_CACHE

    existing = gitee_find_release(owner, repo, token, tag)
    assets = rel.get("assets") or []
    skipped = [a.get("name") for a in assets if (a.get("size") or 0) > GITEE_MAX_ASSET]
    body = rewrite_body(rel.get("body") or "", gh_repo, ge_repo)
    # 已从本站移除的历史版本指引：说明是每次用 GitHub 原文重建的，
    # 必须在这里重新生成，否则手工加的段落会被下次同步覆盖掉。
    removed_note = build_removed_note(gh_repo, GITEE_REMOVED_TAGS)
    if removed_note:
        body = (body + "\n\n" + removed_note).strip()
    note = build_skip_note(gh_repo, tag, skipped)
    if note:
        body = (body + "\n\n" + note).strip()
    name = rel.get("name") or tag
    prerelease = bool(rel.get("prerelease"))

    if existing is None:
        target = rel.get("target_commitish") or "master"
        log(f"    Gitee 缺少发行版 {tag}，将创建（target_commitish={target}）")
        if skipped:
            log(f"    ⚠️ {len(skipped)} 个附件超过 Gitee 单文件 100 MB 上限，将跳过并在说明中标注")
        if dry_run:
            release_id = None
        else:
            try:
                created = gitee_create_release(owner, repo, token, tag=tag, name=name,
                                               body=body, target_commitish=target,
                                               prerelease=prerelease)
            except ApiError as exc:
                log(f"    ! 创建失败：{exc}")
                return False
            release_id = created.get("id")
            if not release_id:
                log(f"    ! 创建返回里没有 id：{str(created)[:300]}")
                return False
            log(f"    已创建发行版 id={release_id}")
    else:
        release_id = existing.get("id")
        log(f"    发行版已存在 id={release_id}")
        old_body = (existing.get("body") or "").strip()
        if body.strip() and body.strip() != old_body:
            log("    说明有差异，更新发行版说明")
            if not dry_run:
                try:
                    gitee_update_release(owner, repo, token, release_id, name=name,
                                         body=body, prerelease=prerelease, tag=tag)
                except ApiError as exc:
                    log(f"    ! 更新说明失败：{exc}")

    have = gitee_asset_names(owner, repo, token, release_id) if release_id else set()

    # 过滤出真正需要上传的附件（已存在的、超单文件上限的不算）
    pending = []
    for asset in assets:
        asset_name = asset.get("name")
        if asset_name in have:
            log(f"    = 附件已存在，跳过：{asset_name}")
            continue
        size = asset.get("size") or 0
        if size > GITEE_MAX_ASSET:
            # 超限是平台硬限制，重试也没用，因此不算失败，只在说明里标注
            log(f"    ⚠️ 超过 Gitee 单附件 100 MB 上限，按设计跳过：{asset_name}"
                f"（{size / 1024 / 1024:.1f} MB）")
            continue
        pending.append({"name": asset_name, "size": size, "raw": asset})

    # ---- 仓库附件配额预检 ----
    # Gitee 社区版「单仓库附件总容量 1 G」，被历史附件占用后，
    # 再传大文件会得到一句笼统的「文件大小已超出仓库附件配额：1 GB」，
    # 看不出是「历史附件挤占」而非平台故障。这里提前判定并给出可执行指引。
    quota_skipped = []
    if pending:
        try:
            used = gitee_repo_attachment_usage(owner, repo, token)
        except Exception as exc:  # noqa: BLE001
            # 统计失败不应阻断同步：退化为「不预检」，让上传自己撞墙
            log(f"    ! 配额统计失败，跳过预检：{exc}")
            used = None

        if used is not None:
            needed = sum(a["size"] for a in pending)
            status = classify(needed, used)
            left = remaining_quota(used)
            log(f"    · 仓库附件配额：已用 {format_mb(used)} / 上限 {format_mb(GITEE_REPO_QUOTA)}"
                f"（剩余 {format_mb(left)}），本次需新增 {format_mb(needed)}")
            if status == "short":
                affordable, rejected = split_affordable(pending, used)
                names = "、".join(a["name"] for a in rejected)
                log(f"    ! {describe_shortage(needed, used)}")
                log(f"    ! 将跳过以下附件（放不下）：{names}")
                if affordable:
                    keep = "、".join(a["name"] for a in affordable)
                    log(f"    · 仍可上传（按体积从小到大贪心）：{keep}")
                else:
                    log("    · 本次没有任何附件能放下")
                quota_skipped = rejected
                pending = affordable
            elif status == "tight":
                log("    ⚠️ 剩余配额不足一个最小附件，下一个版本大概率会因配额失败，"
                    "建议尽快清理历史附件")

    ok = True
    for asset in pending:
        asset_name = asset["name"]
        size = asset["size"]
        log(f"    + 待上传附件 {asset_name}（{size / 1024 / 1024:.1f} MB）")
        if dry_run:
            continue
        local = os.path.join(workdir, asset_name)
        uploaded = False
        try:
            source = github_download_asset(gh_repo, asset["raw"], local, gh_token)
            gitee_upload_asset(owner, repo, token, release_id, local, asset_name)
            uploaded = True
            log(f"      上传完成：{asset_name}（来源 {source}）")
        except Exception as exc:  # noqa: BLE001
            log(f"    ! 附件 {asset_name} 上传失败：{exc}")
            ok = False
        finally:
            if os.path.exists(local):
                os.remove(local)
            if uploaded:
                # 配额占用变了，同步更新缓存，供后续发行版预检使用
                if _QUOTA_USAGE_CACHE is not None:
                    _QUOTA_USAGE_CACHE += size

    # 因配额放不下的附件，要在发行版说明里标注去向（否则用户会以为附件缺失）
    if quota_skipped and release_id:
        note = build_quota_note(gh_repo, tag, [a["name"] for a in quota_skipped])
        if dry_run:
            log("    [dry-run] 将在发行版说明里标注因配额未同步的附件")
        else:
            try:
                gitee_update_release(owner, repo, token, release_id, name=name,
                                     body=(body + "\n\n" + note).strip(),
                                     prerelease=prerelease, tag=tag)
                log("    · 已在发行版说明里标注因配额未同步的附件")
            except ApiError as exc:
                log(f"    ! 标注配额说明失败：{exc}")
                ok = False

    return ok


def main() -> int:
    parser = argparse.ArgumentParser(description="同步 GitHub Release 到 Gitee 发行版")
    parser.add_argument("tags", nargs="*", help="只同步指定 tag（可多个），留空表示全部")
    parser.add_argument("--dry-run", action="store_true", help="只看差异，不写入")
    parser.add_argument("--since", help="只处理发布日期在 YYYY-MM-DD 及之后的发行版（增量闸门）")
    parser.add_argument("--repo", help="Gitee 仓库，形如 owner/repo")
    args = parser.parse_args()

    token = os.environ.get("GITEE_TOKEN", "").strip()
    if not token:
        log("! 未配置 GITEE_TOKEN，跳过 Gitee 发行版同步")
        log("  创建私人令牌：https://gitee.com/profile/personal_access_tokens （scope 选 projects）")
        log("  配置位置：GitHub 仓库 Settings → Secrets and variables → Actions → New repository secret")
        return 0

    gh_repo = os.environ.get("GITHUB_REPOSITORY", "").strip()
    gh_token = os.environ.get("GITHUB_TOKEN", "").strip()
    ge_repo = args.repo or os.environ.get("GITEE_REPO_PATH", "").strip()
    if not ge_repo:
        if not gh_repo:
            log("! 需要 GITHUB_REPOSITORY 或 --repo")
            return 1
        ge_owner = os.environ.get("GITEE_OWNER", "gastation").strip()
        ge_repo = f"{ge_owner}/{gh_repo.split('/', 1)[1]}"

    log(f"GitHub: {gh_repo or '(未指定)'}")
    log(f"Gitee : {ge_repo}")
    if args.dry_run:
        log("模式：dry-run，不做任何写入")

    # 先确认令牌有效，顺便暴露权限问题
    try:
        who = gitee_call("GET", "/user", token)
        log(f"令牌校验通过：Gitee 用户 {who.get('login')}")
    except ApiError as exc:
        log(f"! Gitee 令牌无效或权限不足：{exc}")
        return 1

    try:
        releases = github_releases(gh_repo, gh_token) if gh_repo else []
    except Exception as exc:  # noqa: BLE001
        log(f"! 取 GitHub 发行版列表失败：{exc}")
        return 1
    wanted = set(args.tags)
    if wanted:
        releases = [r for r in releases if r.get("tag_name") in wanted]
    releases = [r for r in releases if not r.get("draft")]
    if args.since:
        cutoff = args.since.strip()

        def published_after(rel) -> bool:
            return (rel.get("published_at") or "")[:10] >= cutoff

        before = len(releases)
        releases = [r for r in releases if published_after(r)]
        log(f"增量闸门 --since {cutoff}：过滤掉 {before - len(releases)} 个历史发行版")
    log(f"待处理发行版 {len(releases)} 个" + (f"（指定 tag）" if wanted else ""))
    log("")

    workdir = os.path.abspath("build/gitee-release-assets")
    os.makedirs(workdir, exist_ok=True)

    failed = 0
    for rel in releases:
        try:
            if not sync_one(gh_repo, ge_repo, token, gh_token, rel, args.dry_run, workdir):
                failed += 1
        except Exception as exc:  # noqa: BLE001
            log(f"! {rel.get('tag_name')} 同步失败：{exc}")
            failed += 1
    log("")
    log(f"完成，失败 {failed} 个")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
