import asyncio
import unittest

from aiohttp.test_utils import TestClient, TestServer

from server.app import SITE_ROOT, create_app
from server.media import now_ms


ROOM = "realtime:live_room_media01"
SONG_FILE = sorted(path.name for path in (SITE_ROOT / "music").glob("*.mp3"))[0]
SONG = {"file": SONG_FILE, "position": 12.5, "playing": True, "loop": False}
VOD = {"type": "vod", "bv": "BV1Q541167Qg", "p": 2, "sec": 20, "dm": False}
LIVE = {"type": "live", "room_id": "22603245"}


class RoomMediaTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.client = TestClient(TestServer(create_app()))
        self.addAsyncCleanup(self.client.close)
        await self.client.start_server()
        self.origin = str(self.client.make_url("/").origin())

    async def send(self, socket, event, payload, ref=None, topic=ROOM):
        await socket.send_json({"topic": topic, "event": event, "payload": payload, "ref": ref})

    async def read(self, socket, event):
        async with asyncio.timeout(3):
            while True:
                message = await socket.receive_json()
                if message["event"] == event:
                    return message["payload"]

    async def join(self, pid, *, modern=True, topic=ROOM):
        socket = await self.client.ws_connect("/realtime", headers={"Origin": self.origin})
        await self.send(socket, "phx_join", {
            "config": {"presence": {"key": pid}},
            "capabilities": ["room_media"] if modern else [],
        }, "join", topic)
        reply = await self.read(socket, "phx_reply")
        self.assertEqual(reply["status"], "ok")
        self.assertEqual("room_media" in reply["response"].get("capabilities", []), modern)
        await self.send(socket, "presence", {"event": "track", "payload": {"n": pid}}, topic=topic)
        await self.read(socket, "presence_state")
        return socket

    async def set_media(self, socket, kind, media, error=None):
        await self.send(socket, "room_media", {"kind": kind, "media": media}, "media")
        reply = await self.read(socket, "phx_reply")
        if error is None:
            self.assertEqual(reply, {"status": "ok", "response": {}})
        else:
            self.assertEqual(reply, {"status": "error", "response": {"reason": error}})

    async def act(self, socket, data):
        await self.send(socket, "broadcast", {"event": "act", "payload": data}, "old")

    async def test_room_timeline_persists_for_late_join_reconnect_and_new_host(self):
        host = await self.join("host")
        state = await self.read(host, "room_media_state")
        self.assertEqual(state["host_id"], "host")
        self.assertIsNone(state["song"])
        self.assertIsNone(state["video"])

        guest = await self.join("guest")
        self.assertEqual((await self.read(guest, "room_media_state"))["host_id"], "host")
        await self.set_media(guest, "song", SONG, "host_only")
        await self.set_media(guest, "video", LIVE, "host_only")

        before = now_ms()
        await self.set_media(host, "song", {**SONG, "delay": 3500, "at": 0})
        state = await self.read(guest, "room_media_state")
        self.assertEqual(state["revision"], 1)
        song = state["song"]
        self.assertEqual(song, {**SONG, "at": song["at"]})
        self.assertGreaterEqual(song["at"], before + 3500)
        self.assertLessEqual(song["at"], state["now"] + 3500)

        await self.set_media(host, "video", LIVE)
        state = await self.read(guest, "room_media_state")
        self.assertEqual(state["revision"], 2)
        self.assertEqual(state["video"], {**LIVE, "at": state["video"]["at"]})
        await guest.close()
        guest = await self.join("guest")
        rejoined = await self.read(guest, "room_media_state")
        self.assertEqual(rejoined["song"], song)
        self.assertEqual(rejoined["video"], state["video"])

        await host.close()
        promoted = await self.read(guest, "room_media_state")
        self.assertEqual(promoted["host_id"], "guest")
        self.assertEqual(promoted["song"], song)
        self.assertEqual(promoted["video"], state["video"])
        late = await self.join("late")
        self.assertEqual((await self.read(late, "room_media_state"))["video"], state["video"])
        await self.set_media(guest, "song", {**SONG, "position": 25, "playing": False})
        paused = await self.read(late, "room_media_state")
        self.assertEqual(paused["song"]["position"], 25)
        self.assertFalse(paused["song"]["playing"])
        await self.set_media(guest, "video", None)
        self.assertIsNone((await self.read(late, "room_media_state"))["video"])

        outside = await self.join("outside", topic="realtime:live_room_outside")
        isolated = await self.read(outside, "room_media_state")
        self.assertEqual(isolated["host_id"], "outside")
        self.assertEqual(isolated["revision"], 0)
        self.assertIsNone(isolated["song"])

    async def test_room_rejects_unrecognized_files_external_urls_and_invalid_timestamps(self):
        host = await self.join("host")
        for kind, media in (
            ("song", {**SONG, "file": f"../{SONG_FILE}"}),
            ("song", {**SONG, "file": "unknown.mp3"}),
            ("song", {**SONG, "position": -1}),
            ("song", {**SONG, "playing": 1}),
            ("video", {**LIVE, "room_id": "https://example.org/video"}),
            ("video", {**VOD, "bv": "BV<script>"}),
            ("video", {**VOD, "p": 0}),
            ("video", {**VOD, "delay": 60_000}),
            ("other", None),
        ):
            with self.subTest(kind=kind, media=media):
                await self.set_media(host, kind, media, "invalid_media")
        guest = await self.join("guest")
        state = await self.read(guest, "room_media_state")
        self.assertEqual(state["revision"], 0)
        self.assertIsNone(state["song"])
        self.assertIsNone(state["video"])

    async def test_legacy_host_video_is_bridged_and_guest_presence_cannot_change_it(self):
        old_host = await self.join("host", modern=False)
        guest = await self.join("guest")
        self.assertIsNone((await self.read(guest, "room_media_state"))["video"])
        old_guest = await self.join("legacy", modern=False)
        await self.read(guest, "presence_state")
        await self.send(old_guest, "presence", {"event": "track", "payload": {
            "n": "renamed", "rv": {"bv": "BV1Q541167Qg", "p": 1, "at": 9999999999999},
        }})
        self.assertNotIn("rv", (await self.read(guest, "presence_state"))["legacy"]["metas"][0])
        for action in ("vs", "vcd"):
            await self.act(old_guest, {"k": action, "bv": VOD["bv"]})
            self.assertEqual((await self.read(old_guest, "phx_reply"))["response"]["reason"], "host_only")

        await self.act(old_host, {"k": "vs", "bv": VOD["bv"], "p": 2, "sec": 20, "dm": 0})
        state = await self.read(guest, "room_media_state")
        self.assertEqual(state["video"], {**VOD, "at": state["video"]["at"]})
        legacy_action = (await self.read(old_guest, "broadcast"))["payload"]
        self.assertEqual(legacy_action["f"], "host")
        self.assertEqual(legacy_action["bv"], VOD["bv"])
        await old_host.close()
        self.assertEqual((await self.read(guest, "room_media_state"))["host_id"], "guest")
        await self.set_media(guest, "video", {**VOD, "p": 3})
        self.assertEqual((await self.read(old_guest, "broadcast"))["payload"]["p"], 3)
