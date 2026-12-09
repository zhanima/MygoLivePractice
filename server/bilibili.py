"""Resolve room links and event pages using Bilibili's public metadata."""

import asyncio
import json
import re

from aiohttp import ClientError, ClientSession, DummyCookieJar, TCPConnector, web
from yarl import URL

from .media import LIVE_ROOM_ID


LIVE_ORIGIN = URL("https://live.bilibili.com")
LIVE_API_ORIGIN = URL("https://api.live.bilibili.com")
REDIRECT_STATUSES = (301, 302, 303, 307, 308)
MAX_PAGE_BYTES = 512 * 1024
MAX_EVENT_FEEDS = 16
BILIBILI_SESSION = web.AppKey("bilibili_session", ClientSession)


def _page_data(html: str, name: str) -> dict:
    assignment = re.search(rf"\bwindow\.{name}\s*=\s*", html)
    if assignment is not None:
        try:
            data, _ = json.JSONDecoder().raw_decode(html, assignment.end())
            if isinstance(data, dict):
                return data
        except (ValueError, RecursionError):
            pass
    return {}


def _room_id(value: object) -> str | None:
    if type(value) in (str, int):
        room_id = str(value)
        if LIVE_ROOM_ID.fullmatch(room_id):
            return room_id
    return None


def _initialized_room_id(room: object) -> str | None:
    if isinstance(room, dict) and room.get("code") == 0:
        data = room.get("data")
        if isinstance(data, dict):
            return _room_id(data.get("room_id"))
    return None


def room_ids_from_page(html: str) -> list[str]:
    room = _page_data(html, "__NEPTUNE_IS_MY_WAIFU__").get("roomInitRes")
    if room_id := _initialized_room_id(room):
        return [room_id]

    event = _page_data(html, "__BILIACT_EVAPAGEDATA__")
    nodes = [event.get("layerTree")]
    while nodes:
        node = nodes.pop()
        if isinstance(node, list):
            nodes.extend(reversed(node))
        elif isinstance(node, dict):
            if node.get("name") == "EraLiveNonRevenuePlayer":
                props = node.get("props")
                rooms = props.get("roomsConfig") if isinstance(props, dict) else None
                if isinstance(rooms, list):
                    room_ids = [
                        room_id for entry in rooms
                        if isinstance(entry, dict) and (room_id := _room_id(entry.get("roomId")))
                    ]
                    if room_ids:
                        return list(dict.fromkeys(room_ids))
            nodes.extend((node.get("children"), node.get("slots")))
    return []


async def _read_limited(response, limit):
    try:
        await response.content.readexactly(limit + 1)
    except asyncio.IncompleteReadError as body:
        return body.partial
    return b""


async def _api_room_id(session, public_id):
    url = LIVE_API_ORIGIN.with_path("/room/v1/Room/room_init")
    try:
        async with asyncio.timeout(1.5):
            async with session.get(
                url, params={"id": public_id}, headers={"Accept": "application/json"}, allow_redirects=False
            ) as response:
                if response.status == 200:
                    return _initialized_room_id(json.loads(await _read_limited(response, 16 * 1024)))
    except (ClientError, TimeoutError, ValueError, RecursionError):
        pass
    return None


def _room_redirect(url, response):
    if response.status not in REDIRECT_STATUSES or "Location" not in response.headers:
        return None
    target = url.join(URL(response.headers["Location"]))
    if target.origin() == LIVE_ORIGIN and target.user is None and LIVE_ROOM_ID.fullmatch(target.path.strip("/")):
        return target
    return None


async def _page_room_ids(session, public_id):
    url = LIVE_ORIGIN / public_id
    for _ in range(3):
        async with session.get(url, allow_redirects=False) as response:
            if response.status == 200:
                body = await _read_limited(response, MAX_PAGE_BYTES)
                return room_ids_from_page(body.decode("utf-8", errors="replace"))
            target = _room_redirect(url, response)
            if target is None:
                break
            url = target
    return []


async def _aliases_match(session, room_id, public_id):
    url = LIVE_ORIGIN / room_id
    try:
        async with asyncio.timeout(1.25):
            for _ in range(3):
                async with session.head(url, allow_redirects=False) as response:
                    target = _room_redirect(url, response)
                if target is None or target == url:
                    break
                if target.path.strip("/") == public_id:
                    return True
                url = target
    except (ClientError, TimeoutError, ValueError):
        pass
    return False


async def bilibili_session(app):
    headers = {"User-Agent": "MygoLivePractice/1.0 (+https://github.com/Ames575/MygoLivePractice)", "Accept": "text/html"}
    async with ClientSession(connector=TCPConnector(limit=4), cookie_jar=DummyCookieJar(), headers=headers) as session:
        app[BILIBILI_SESSION] = session
        yield


async def resolve_bilibili_room(request):
    public_id = request.match_info["id"]
    if not LIVE_ROOM_ID.fullmatch(public_id):
        raise web.HTTPNotFound()

    session = request.app[BILIBILI_SESSION]
    try:
        async with asyncio.timeout(4):
            room_id = await _api_room_id(session, public_id)
            if room_id is None:
                room_ids = await _page_room_ids(session, public_id)
                if not room_ids:
                    raise web.HTTPNotFound()
                if public_id in room_ids:
                    room_id = public_id
                elif len(room_ids) == 1:
                    room_id = room_ids[0]
                else:
                    # Shared activity HTML can advertise multiple feeds under different short URLs.
                    candidates = room_ids[:MAX_EVENT_FEEDS]
                    matches = await asyncio.gather(*(_aliases_match(session, candidate, public_id) for candidate in candidates))
                    room_id = next(
                        (candidate for candidate, matches_alias in zip(candidates, matches) if matches_alias), room_ids[0]
                    )
    except (ClientError, TimeoutError, ValueError):
        raise web.HTTPBadGateway() from None
    return web.json_response({"room_id": room_id}, headers={"Cache-Control": "max-age=60"})
