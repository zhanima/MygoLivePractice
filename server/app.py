import argparse
import os
from pathlib import Path

from aiohttp import web

from .bilibili import bilibili_session, resolve_bilibili_room
from .realtime import DEFAULT_MAX_ROOM_PLAYERS, ROOM_CODE, RoomRelay


SITE_ROOT = Path(__file__).resolve().parents[1]


async def index(request):
    return web.FileResponse(SITE_ROOT / "index.html", headers={"Cache-Control": "no-cache"})


async def health(request):
    return web.Response(text="ok\n", headers={"Cache-Control": "no-store"})


async def room_link(request):
    code = request.match_info["code"].lower()
    if ROOM_CODE.fullmatch(code) is None:
        raise web.HTTPNotFound()
    raise web.HTTPFound(location=f"/?room={code}")


async def response_headers(request, response):
    response.headers.setdefault("Referrer-Policy", "no-referrer")
    response.headers.setdefault("X-Content-Type-Options", "nosniff")


def create_app(max_room_players: int = DEFAULT_MAX_ROOM_PLAYERS):
    app = web.Application()
    music = SITE_ROOT / "music"
    song_files = frozenset(
        path.name for path in music.glob("*") if path.suffix.lower() == ".mp3" and path.is_file() and not path.is_symlink()
    )
    relay = RoomRelay(max_room_players, song_files=song_files)

    async def room_directory(request):
        return web.json_response({"rooms": relay.active_rooms()}, headers={"Cache-Control": "no-store"})

    app.cleanup_ctx.append(bilibili_session)
    app.on_response_prepare.append(response_headers)
    app.on_shutdown.append(relay.shutdown)
    app.router.add_get("/", index)
    app.router.add_get("/index.html", index)
    app.router.add_get("/healthz", health)
    app.router.add_get("/rooms", room_directory)
    app.router.add_get("/r/{code}", room_link)
    app.router.add_get("/realtime", relay.handle, allow_head=False)
    app.router.add_get("/bilibili/live/{id}", resolve_bilibili_room, allow_head=False)
    app.router.add_static("/assets/", SITE_ROOT / "assets")
    app.router.add_static("/music/", music)
    return app


def main():
    parser = argparse.ArgumentParser(description="Serve MyGO!!!!! Live Practice and its rooms")
    parser.add_argument("--host", default=os.environ.get("MYGO_HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=os.environ.get("MYGO_PORT", "8080"))
    parser.add_argument(
        "--max-room-players",
        type=int,
        default=os.environ.get("MYGO_MAX_ROOM_PLAYERS", DEFAULT_MAX_ROOM_PLAYERS),
    )
    args = parser.parse_args()
    try:
        app = create_app(args.max_room_players)
    except ValueError as error:
        parser.error(str(error))
    web.run_app(app, host=args.host, port=args.port, access_log=None)


if __name__ == "__main__":
    main()
