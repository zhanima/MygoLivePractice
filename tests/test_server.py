import unittest

from aiohttp import WSMsgType, WSServerHandshakeError
from aiohttp.test_utils import TestClient, TestServer

from server.app import create_app


ROOM = "realtime:live_room_blue01"
OTHER_ROOM = "realtime:live_room_red02"


class ServerTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.client = TestClient(TestServer(create_app()))
        self.addAsyncCleanup(self.client.close)
        await self.client.start_server()
        self.origin = str(self.client.make_url("/").origin())

    async def connect(self):
        return await self.client.ws_connect("/realtime", headers={"Origin": self.origin})

    async def send(self, ws, topic, event, payload, ref):
        await ws.send_json({"topic": topic, "event": event, "payload": payload, "ref": ref})

    async def next_event(self, ws, event, topic):
        message = await ws.receive_json(timeout=3)
        self.assertEqual(message["event"], event, message)
        if topic is not None:
            self.assertEqual(message["topic"], topic, message)
        return message

    async def assert_reply(self, ws, topic, ref, status="ok"):
        message = await self.next_event(ws, "phx_reply", topic)
        self.assertEqual(message["ref"], ref)
        self.assertEqual(message["payload"]["status"], status)

    async def join(self, ws, player, topic=ROOM, status="ok"):
        payload = {
            "config": {
                "broadcast": {"ack": False, "self": False},
                "presence": {"key": player},
                "private": False,
            }
        }
        await self.send(ws, topic, "phx_join", payload, "1")
        await self.assert_reply(ws, topic if status == "ok" else None, "1", status)

    async def track(self, ws, player, name, topic=ROOM):
        payload = {
            "type": "presence",
            "event": "track",
            "payload": {"pid": player, "n": name, "c": "#77bbdd", "t0": 1000},
        }
        await self.send(ws, topic, "presence", payload, "2")

    async def assert_presence(self, ws, names, topic=ROOM):
        message = await self.next_event(ws, "presence_state", topic)
        state = message["payload"]
        self.assertEqual(set(state), set(names))
        for player, name in names.items():
            self.assertEqual(len(state[player]["metas"]), 1)
            metadata = state[player]["metas"][0]
            self.assertEqual(metadata["pid"], player)
            self.assertEqual(metadata["n"], name)
            self.assertEqual(metadata["c"], "#77bbdd")

    async def heartbeat(self, ws, ref):
        await self.send(ws, "phoenix", "heartbeat", {}, ref)
        await self.assert_reply(ws, "phoenix", ref)

    async def test_circle_action_and_late_join_snapshot(self):
        host, guest = await self.connect(), await self.connect()
        motion = {"id": "raisnake", "at": 3100, "start": 3000, "bpm": 140, "circleId": "round-1"}
        round_state = {
            "id": "round-1", "rev": 1, "by": "phost", "owner": "phost", "name": "Host",
            "members": ["phost"], "count": 1, "spawns": [3000], "acks": ["open-1"],
            "arrivals": [{"at": 3000, "angle": 1, "x": 1, "z": 4, "distance": 2, "finish": 3500}],
            "run": motion, "runOwner": "phost", "baseline": 0,
        }
        for ws, player in ((host, "phost"), (guest, "pguest")):
            config = {"config": {"presence": {"key": player}}, "capabilities": ["circle_v1"]}
            await self.send(ws, ROOM, "phx_join", config, "1")
            reply = await self.next_event(ws, "phx_reply", ROOM)
            self.assertIn("circle_v1", reply["payload"]["response"]["capabilities"])
            room_meta = {"motion": motion, "round": round_state} if player == "phost" else {}
            await self.send(ws, ROOM, "presence", {
                "event": "track", "payload": {"pid": player, "n": player, **room_meta},
            }, "2")
            state = await self.next_event(ws, "presence_state", ROOM)
            self.assertEqual(state["payload"]["phost"]["metas"][0]["round"], round_state)
            if player == "pguest":
                await self.next_event(host, "presence_state", ROOM)

        cut = {**motion, "id": "romance", "at": 3200, "start": 3200}
        await self.send(host, ROOM, "broadcast", {
            "event": "act", "payload": {"k": "wmotion", "motion": cut},
        }, "3")
        action = await self.next_event(guest, "broadcast", ROOM)
        self.assertEqual(action["payload"]["payload"], {"k": "wmotion", "motion": cut, "f": "phost"})

    async def test_static_page_and_health(self):
        async with self.client.get("/") as response:
            self.assertEqual(response.status, 200)
            self.assertEqual(response.content_type, "text/html")
            self.assertIn("<!doctype html>", (await response.text()).lower())
        async with self.client.get("/healthz") as response:
            self.assertEqual(response.status, 200)

    async def test_directory_lists_only_rooms_with_tracked_players(self):
        async with TestClient(TestServer(create_app(2))) as client:
            origin = str(client.make_url("/").origin())
            host, guest, pending = [await client.ws_connect("/realtime", headers={"Origin": origin}) for _ in range(3)]

            async def assert_rooms(expected):
                async with client.get("/rooms") as response:
                    self.assertEqual(response.status, 200)
                    self.assertEqual(response.headers["Cache-Control"], "no-store")
                    self.assertEqual(await response.json(), {"rooms": expected})

            blue = {"code": "blue01", "players": 1, "max_players": 2}
            red = {"code": "red02", "players": 1, "max_players": 2}
            await self.join(host, "phost")
            await self.join(guest, "pguest")
            await self.join(pending, "pother", OTHER_ROOM)
            await assert_rooms([])

            await self.track(host, "phost", "Host")
            await self.assert_presence(host, {"phost": "Host"})
            await self.assert_presence(guest, {"phost": "Host"})
            await assert_rooms([blue])

            await self.track(guest, "pguest", "Guest")
            names = {"phost": "Host", "pguest": "Guest"}
            await self.assert_presence(host, names)
            await self.assert_presence(guest, names)
            await self.track(pending, "pother", "Other", OTHER_ROOM)
            await self.assert_presence(pending, {"pother": "Other"}, OTHER_ROOM)
            await assert_rooms([{**blue, "players": 2}, red])

            await guest.close()
            await self.assert_presence(host, {"phost": "Host"})
            await assert_rooms([blue, red])

            await self.send(host, ROOM, "phx_leave", {}, "3")
            self.assertEqual((await host.receive(timeout=3)).type, WSMsgType.CLOSE)
            await assert_rooms([red])

    async def test_directory_join_rejects_missing_or_untracked_rooms(self):
        config = {"config": {"presence": {"key": "pguest"}}, "join_existing": True}

        async def assert_room_closed():
            guest = await self.connect()
            await self.send(guest, ROOM, "phx_join", config, "1")
            reply = await self.next_event(guest, "phx_reply", ROOM)
            self.assertEqual(reply["payload"], {"status": "error", "response": {"reason": "room_closed"}})
            await guest.close()

        await assert_room_closed()
        host = await self.connect()
        await self.join(host, "phost")
        await assert_room_closed()

        await self.track(host, "phost", "Host")
        await self.assert_presence(host, {"phost": "Host"})
        guest = await self.connect()
        await self.send(guest, ROOM, "phx_join", config, "1")
        await self.assert_reply(guest, ROOM, "1")

    async def test_websocket_rejects_missing_or_foreign_origin(self):
        for headers in ({}, {"Origin": "https://example.com"}):
            with self.subTest(headers=headers):
                with self.assertRaises(WSServerHandshakeError) as result:
                    await self.client.ws_connect("/realtime", headers=headers)
                self.assertEqual(result.exception.status, 403)

    async def test_invalid_join_is_rejected(self):
        for topic, player in (("realtime:unrelated", "palice"), (ROOM, "")):
            with self.subTest(topic=topic, player=player):
                ws = await self.connect()
                await self.join(ws, player, topic, status="error")
                await ws.close()

    async def test_action_and_presence_are_scoped_to_the_room(self):
        alice, bob, outsider = [await self.connect() for _ in range(3)]
        await self.join(alice, "palice")
        await self.join(bob, "pbob")
        await self.join(outsider, "poutsider", OTHER_ROOM)
        await self.track(outsider, "poutsider", "Outsider", OTHER_ROOM)
        await self.assert_presence(outsider, {"poutsider": "Outsider"}, OTHER_ROOM)

        await self.track(alice, "palice", "Alice")
        await self.assert_presence(alice, {"palice": "Alice"})
        await self.assert_presence(bob, {"palice": "Alice"})

        await self.track(bob, "pbob", "Bob")
        names = {"palice": "Alice", "pbob": "Bob"}
        await self.assert_presence(alice, names)
        await self.assert_presence(bob, names)
        await self.heartbeat(bob, "3")
        await self.heartbeat(outsider, "3")

        action = {"f": "palice", "k": "j0", "p": 1.2, "d": 0.25}
        payload = {"type": "broadcast", "event": "act", "payload": action}
        await self.send(alice, ROOM, "broadcast", payload, "4")
        message = await self.next_event(bob, "broadcast", ROOM)
        self.assertEqual(message["payload"], payload)

        # A heartbeat reply must be the next frame on connections outside the relay.
        await self.heartbeat(alice, "5")
        await self.heartbeat(outsider, "5")

    async def test_leave_and_disconnect_update_presence(self):
        alice, bob, casey = [await self.connect() for _ in range(3)]
        expected_names = {}
        joined = []
        for ws, player, name in ((alice, "palice", "Alice"), (bob, "pbob", "Bob"), (casey, "pcasey", "Casey")):
            await self.join(ws, player)
            await self.track(ws, player, name)
            joined.append(ws)
            expected_names[player] = name
            for participant in joined:
                await self.assert_presence(participant, expected_names)

        await self.send(bob, ROOM, "phx_leave", {}, "3")
        await self.assert_presence(alice, {"palice": "Alice", "pcasey": "Casey"})
        await self.assert_presence(casey, {"palice": "Alice", "pcasey": "Casey"})

        await casey.close()
        await self.assert_presence(alice, {"palice": "Alice"})

    async def test_configured_room_capacity_above_twenty(self):
        limit = 22
        async with TestClient(TestServer(create_app(limit))) as client:
            origin = str(client.make_url("/").origin())

            async def try_join(player):
                ws = await client.ws_connect("/realtime", headers={"Origin": origin})
                config = {"config": {"presence": {"key": player}}}
                await self.send(ws, ROOM, "phx_join", config, "1")
                return (await self.next_event(ws, "phx_reply", ROOM))["payload"]

            for index in range(limit):
                self.assertEqual(await try_join(f"p{index}"), {
                    "status": "ok", "response": {"max_players": limit},
                })
            self.assertEqual((await try_join("overflow"))["response"]["reason"], "room_full")
            self.assertEqual((await try_join("p0"))["response"]["reason"], "player_in_use")
