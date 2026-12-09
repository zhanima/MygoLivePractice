import asyncio
import json
import unittest

from aiohttp import WSMsgType
from aiohttp.test_utils import TestClient, TestServer

from server.app import create_app
from server.realtime import (
    ACTION_BATCH_MIN_PLAYERS, MAX_ACTIONS_PER_BATCH, _Action, _Peer, _Room, _encode,
    _room_frame_prefix,
)


ROOM = "realtime:live_room_batch1"


class RecordingSocket:
    def __init__(self):
        self.frames = asyncio.Queue()

    async def send_frame(self, data, opcode):
        self.frames.put_nowait((opcode, json.loads(data)))


class ActionBatchTests(unittest.IsolatedAsyncioTestCase):
    async def drain(self, peer, frame_count):
        writer = asyncio.create_task(peer.write_messages())
        try:
            return [await asyncio.wait_for(peer.socket.frames.get(), 1) for _ in range(frame_count)]
        finally:
            writer.cancel()
            await asyncio.gather(writer, return_exceptions=True)

    async def test_batch_preserves_action_edges_and_control_order(self):
        prefix = _room_frame_prefix(ROOM, b"player_actions") + b',"payload":{"actions":['
        peer = _Peer(RecordingSocket(), None, batch_prefix=prefix)
        actions = [{"f": "player", "k": key} for key in ("s0", "s1", "j0", "j1")]
        actions.append({"f": "player", "k": "msg", "m": "応援"})
        for action in actions[:2]:
            peer.send_action(_Action.encode(ROOM, action))
        peer.send(_encode("phoenix", "phx_reply", {"status": "ok"}, "7"))
        for action in actions[2:]:
            peer.send_action(_Action.encode(ROOM, action))

        frames = await self.drain(peer, 3)
        self.assertTrue(all(opcode == WSMsgType.TEXT for opcode, _ in frames))
        first, heartbeat, second = [packet for _, packet in frames]
        self.assertEqual(first, {
            "topic": ROOM, "event": "player_actions", "payload": {"actions": actions[:2]}, "ref": None,
        })
        self.assertEqual(heartbeat["ref"], "7")
        self.assertEqual(second["payload"]["actions"], actions[2:])

    async def test_batch_limit_and_legacy_frames(self):
        prefix = _room_frame_prefix(ROOM, b"player_actions") + b',"payload":{"actions":['
        modern = _Peer(RecordingSocket(), None, batch_prefix=prefix)
        legacy = _Peer(RecordingSocket(), None)
        actions = [{"f": "player", "k": "j0", "i": i} for i in range(MAX_ACTIONS_PER_BATCH + 1)]
        for data in actions:
            action = _Action.encode(ROOM, data)
            modern.send_action(action)
            legacy.send_action(action)

        (_, batch), (_, single) = await self.drain(modern, 2)
        self.assertEqual(batch["payload"]["actions"], actions[:-1])
        self.assertEqual(single["event"], "broadcast")
        self.assertEqual(single["payload"]["payload"], actions[-1])
        unbatched = [packet for _, packet in await self.drain(legacy, len(actions))]
        self.assertTrue(all(packet["event"] == "broadcast" for packet in unbatched))
        self.assertEqual([packet["payload"]["payload"] for packet in unbatched], actions)

    async def test_active_room_defers_only_batch_clients_and_flushes_control_in_order(self):
        prefix = _room_frame_prefix(ROOM, b"player_actions") + b',"payload":{"actions":['
        modern = _Peer(RecordingSocket(), None, batch_prefix=prefix)
        next_modern = _Peer(RecordingSocket(), None, batch_prefix=prefix)
        legacy = _Peer(RecordingSocket(), None)
        sender = _Peer(RecordingSocket(), None, batch_prefix=prefix)
        peers = {"modern": modern, "next_modern": next_modern, "legacy": legacy, "sender": sender}
        while len(peers) < ACTION_BATCH_MIN_PLAYERS:
            peers[str(len(peers))] = _Peer(RecordingSocket(), None)
        room = _Room(peers)

        first = _Action.encode(ROOM, {"k": "j0"})
        room.broadcast_action(sender, first)
        self.assertIsNone(room.action_flush)
        self.assertTrue(modern.ready.is_set())
        self.assertIs(modern.outgoing[0], first)
        self.assertFalse(sender.outgoing)
        for peer in (modern, next_modern, legacy):
            peer.outgoing.clear()
            peer.ready.clear()

        room.last_action = asyncio.get_running_loop().time()
        room.broadcast_action(sender, _Action.encode(ROOM, {"k": "j1"}))
        timer = room.action_flush
        self.assertIsNotNone(timer)
        room.broadcast_action(sender, _Action.encode(ROOM, {"k": "j0"}))
        self.assertIs(room.action_flush, timer)
        self.assertTrue(legacy.ready.is_set())
        self.assertFalse(modern.ready.is_set())
        self.assertFalse(next_modern.ready.is_set())

        modern.send(_encode("phoenix", "phx_reply", {"status": "ok"}, "7"))
        self.assertTrue(modern.ready.is_set())
        (_, batch), (_, heartbeat) = await self.drain(modern, 2)
        self.assertEqual(batch["payload"]["actions"], [{"k": "j1"}, {"k": "j0"}])
        self.assertEqual(heartbeat["ref"], "7")
        await asyncio.wait_for(next_modern.ready.wait(), 1)
        self.assertIsNone(room.action_flush)


class MixedRosterTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.client = TestClient(TestServer(create_app(80)))
        self.addAsyncCleanup(self.client.close)
        await self.client.start_server()

    async def packet(self, ws, event):
        message = await ws.receive_json(timeout=3)
        self.assertEqual(message["event"], event, message)
        self.assertEqual(message["topic"], ROOM)
        return message["payload"]

    async def join(self, pid, capabilities=()):
        origin = str(self.client.make_url("/").origin())
        ws = await self.client.ws_connect("/realtime", headers={"Origin": origin})
        payload = {"config": {"presence": {"key": pid}}}
        if capabilities:
            payload["capabilities"] = capabilities
        await ws.send_json({"topic": ROOM, "event": "phx_join", "payload": payload, "ref": "1"})
        reply = await self.packet(ws, "phx_reply")
        self.assertEqual(reply["status"], "ok")
        return ws, reply["response"]

    async def track(self, ws, name):
        await ws.send_json({
            "topic": ROOM, "event": "presence", "payload": {"event": "track", "payload": {"n": name}},
        })

    async def test_mixed_snapshot_delta_and_rejoin(self):
        legacy, reply = await self.join("legacy")
        self.assertEqual(reply, {"max_players": 80})
        modern, reply = await self.join("modern", ["action_batch", "roster_delta", "unknown", {}])
        self.assertEqual(reply, {"max_players": 80, "capabilities": ["action_batch", "roster_delta"]})

        await self.track(legacy, "Legacy")
        self.assertEqual(set(await self.packet(legacy, "presence_state")), {"legacy"})
        await self.track(modern, "Modern")
        for ws in (legacy, modern):
            self.assertEqual(set(await self.packet(ws, "presence_state")), {"legacy", "modern"})

        await self.track(legacy, "Updated")
        snapshot = await self.packet(legacy, "presence_state")
        self.assertEqual(snapshot["legacy"]["metas"], [{"n": "Updated", "pid": "legacy"}])
        self.assertEqual(await self.packet(modern, "players_delta"), {
            "upserts": [{"n": "Updated", "pid": "legacy"}], "removes": [],
            "host_id": "legacy", "count": 2, "max_players": 80,
        })

        await legacy.close()
        self.assertEqual(await self.packet(modern, "players_delta"), {
            "upserts": [], "removes": ["legacy"], "host_id": "modern", "count": 1, "max_players": 80,
        })

        rejoined, _ = await self.join("legacy", ["roster_delta"])
        await self.track(rejoined, "Rejoined")
        self.assertEqual(set(await self.packet(rejoined, "presence_state")), {"legacy", "modern"})
        self.assertEqual(await self.packet(modern, "players_delta"), {
            "upserts": [{"n": "Rejoined", "pid": "legacy"}], "removes": [],
            "host_id": "modern", "count": 2, "max_players": 80,
        })
