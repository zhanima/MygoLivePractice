import asyncio
import unittest
from unittest.mock import patch

from aiohttp import WSMsgType
from aiohttp.test_utils import TestClient, TestServer

from server.app import create_app
from server.voice import (
    KICKED_CODE,
    MAX_ACTIVE_SPEAKERS,
    MAX_OPUS_PACKET_BYTES,
    OPUS_PREFIX,
    VOICE_CAPABILITY,
    VOICE_FRAME_BYTES,
)


ROOM = "realtime:live_room_voice1"
OTHER_ROOM = "realtime:live_room_voice2"
AUDIO = bytes(VOICE_FRAME_BYTES)
OPUS_AUDIO = b"\x10\x26\xa1"


def audio_record(pid):
    return bytes([len(pid)]) + pid.encode("ascii") + AUDIO


def opus_record(pid):
    return bytes([len(pid)]) + pid.encode("ascii") + len(OPUS_AUDIO).to_bytes(2, "little") + OPUS_AUDIO


class VoiceTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.client = TestClient(TestServer(create_app()))
        self.addAsyncCleanup(self.client.close)
        await self.client.start_server()
        self.origin = str(self.client.make_url("/").origin())

    async def send(self, socket, event, payload, ref=None, topic=ROOM):
        await socket.send_json({"topic": topic, "event": event, "payload": payload, "ref": ref})

    async def event(self, socket, event, *, ref=None, match=lambda _: True):
        async with asyncio.timeout(3):
            while True:
                frame = await socket.receive_json()
                if frame["event"] == event and (ref is None or frame["ref"] == ref) and match(frame["payload"]):
                    return frame["payload"]

    async def connect(self):
        return await self.client.ws_connect("/realtime", headers={"Origin": self.origin}, autoping=False)

    async def join(self, pid, topic=ROOM, *, track=True, expected_reason=None):
        socket = await self.connect()
        await self.send(socket, "phx_join", {
            "config": {"presence": {"key": pid}},
            "capabilities": [VOICE_CAPABILITY],
        }, "join", topic)
        reply = await self.event(socket, "phx_reply", ref="join")
        if expected_reason:
            self.assertEqual(reply, {"status": "error", "response": {"reason": expected_reason}})
            return socket, None
        self.assertEqual(reply["status"], "ok")
        if track:
            await self.track(socket, pid, topic)
        return socket, reply["response"]["voice_ticket"]

    async def track(self, socket, pid, topic):
        await self.send(socket, "presence", {"event": "track", "payload": {"n": pid}}, topic=topic)
        return await self.event(socket, "room_moderation")

    async def voice(self, ticket, error=None, *, batch=False, codec=None):
        socket = await self.connect()
        payload = {"ticket": ticket}
        if batch:
            payload["batch"] = True
        if codec is not None:
            payload["codecs"] = ["opus", "adpcm"]
        await socket.send_json({"event": "voice_join", "payload": payload})
        reply = await socket.receive_json(timeout=3)
        expected = {"event": "voice_error", "reason": error} if error else {"event": "voice_ready"}
        if codec is not None:
            expected["codec"] = codec
        self.assertEqual(reply, expected)
        return socket

    async def voice_sync(self, socket):
        await socket.ping(b"voice-order")
        ack = await socket.receive(timeout=3)
        self.assertEqual((ack.type, ack.data), (WSMsgType.PONG, b"voice-order"))

    async def voice_settings(self, socket, *, mic=False, listening=False):
        await socket.send_json({
            "event": "voice_settings",
            "payload": {"mic": mic, "listening": listening},
        })
        await self.voice_sync(socket)

    async def assert_codec(self, socket, codec):
        reply = await socket.receive_json(timeout=3)
        self.assertEqual(reply, {"event": "voice_codec", "codec": codec})

    async def moderate(self, actor, target, action, expected_reason=None):
        await self.send(actor, "moderate", {"pid": target, "action": action}, "mod")
        reply = await self.event(actor, "phx_reply", ref="mod")
        payload = {"reason": expected_reason} if expected_reason else {}
        self.assertEqual(reply, {"status": "error" if expected_reason else "ok", "response": payload})

    async def chat(self, socket, text):
        await self.send(socket, "broadcast", {"event": "act", "payload": {"k": "msg", "m": text}}, "chat")

    async def assert_audio(self, socket, pid, *, codec="adpcm"):
        message = await socket.receive(timeout=3)
        self.assertEqual(message.type, WSMsgType.BINARY)
        expected = b"\xfe" + opus_record(pid) if codec == "opus" else audio_record(pid)
        self.assertEqual(message.data, expected)

    async def assert_quiet(self, socket):
        with self.assertRaises(TimeoutError):
            await socket.receive(timeout=0.05)

    async def test_only_active_sessions_can_authorize_voice(self):
        await self.voice("invalid", "invalid_voice_ticket")
        game, ticket = await self.join("alice", track=False)
        await self.voice(ticket, "invalid_voice_ticket")
        await self.track(game, "alice", ROOM)
        voice = await self.voice(ticket)
        await self.voice(ticket, "voice_in_use")

        await game.close()
        self.assertEqual((await voice.receive(timeout=3)).type, WSMsgType.CLOSE)
        await self.voice(ticket, "invalid_voice_ticket")

    async def test_voice_is_room_scoped_and_both_switches_are_independent(self):
        _, alice_ticket = await self.join("alice")
        _, bob_ticket = await self.join("bob")
        _, charlie_ticket = await self.join("charlie", OTHER_ROOM)
        alice, bob, charlie = [await self.voice(ticket) for ticket in (alice_ticket, bob_ticket, charlie_ticket)]

        await self.voice_settings(bob, listening=True)
        await self.voice_settings(charlie, listening=True)
        await alice.send_bytes(AUDIO)
        await self.voice_sync(alice)
        await self.assert_quiet(bob)

        await self.voice_settings(alice, mic=True)
        await alice.send_bytes(AUDIO[:-1])
        await self.voice_sync(alice)
        await self.assert_quiet(bob)
        await alice.send_bytes(AUDIO)
        await self.assert_audio(bob, "alice")
        await self.assert_quiet(charlie)

        await self.voice_settings(bob, listening=False)
        await alice.send_bytes(AUDIO)
        await self.voice_sync(alice)
        await self.assert_quiet(bob)

    async def test_opus_negotiation_falls_back_for_legacy_or_local_codec_failure(self):
        _, alice_ticket = await self.join("alice")
        _, bob_ticket = await self.join("bob")
        _, legacy_ticket = await self.join("legacy")
        alice = await self.voice(alice_ticket, codec="opus")
        bob = await self.voice(bob_ticket, codec="opus", batch=True)
        await self.voice_settings(alice, mic=True)
        await self.voice_settings(bob, listening=True)

        await alice.send_bytes(AUDIO)
        await alice.send_bytes(OPUS_PREFIX + bytes(MAX_OPUS_PACKET_BYTES + 1))
        await self.voice_sync(alice)
        await self.assert_quiet(bob)
        await alice.send_bytes(OPUS_PREFIX + OPUS_AUDIO)
        await self.assert_audio(bob, "alice", codec="opus")

        legacy = await self.voice(legacy_ticket)
        await self.assert_codec(alice, "adpcm")
        await self.assert_codec(bob, "adpcm")
        await self.voice_settings(legacy, listening=True)
        await alice.send_bytes(OPUS_PREFIX + OPUS_AUDIO)
        await self.voice_sync(alice)
        await self.assert_quiet(bob)
        await alice.send_bytes(AUDIO)
        await self.assert_audio(bob, "alice")
        await self.assert_audio(legacy, "alice")

        await legacy.close()
        await self.assert_codec(alice, "opus")
        await self.assert_codec(bob, "opus")
        await alice.send_bytes(OPUS_PREFIX + OPUS_AUDIO)
        await self.assert_audio(bob, "alice", codec="opus")

        await alice.send_json({
            "event": "voice_settings",
            "payload": {"mic": True, "listening": False, "opus": False},
        })
        await self.assert_codec(alice, "adpcm")
        await self.assert_codec(bob, "adpcm")
        await alice.send_bytes(AUDIO)
        await self.assert_audio(bob, "alice")

    @patch("server.voice.VOICE_BATCH_SECONDS", 10)
    @patch("server.voice.MAX_BATCH_PACKETS", 2)
    async def test_opus_batches_keep_speaker_identity_and_discard_revoked_audio(self):
        host, host_ticket = await self.join("host")
        _, player_ticket = await self.join("player")
        _, listener_ticket = await self.join("listener")
        host_voice = await self.voice(host_ticket, batch=True, codec="opus")
        player = await self.voice(player_ticket, batch=True, codec="opus")
        listener = await self.voice(listener_ticket, batch=True, codec="opus")
        await self.voice_settings(host_voice, mic=True, listening=True)
        await self.voice_settings(player, mic=True)
        await self.voice_settings(listener, listening=True)

        await host_voice.send_bytes(OPUS_PREFIX + OPUS_AUDIO)
        await self.assert_audio(listener, "host", codec="opus")
        await player.send_bytes(OPUS_PREFIX + OPUS_AUDIO)
        await self.voice_sync(player)
        await host_voice.send_bytes(OPUS_PREFIX + OPUS_AUDIO)
        bundle = await listener.receive(timeout=3)
        self.assertEqual(bundle.type, WSMsgType.BINARY)
        self.assertEqual(bundle.data, b"\xfe" + opus_record("player") + opus_record("host"))
        await self.assert_audio(host_voice, "player", codec="opus")

        await player.send_bytes(OPUS_PREFIX + OPUS_AUDIO)
        await self.voice_sync(player)
        await self.moderate(host, "player", "mic_off")
        await self.moderate(host, "player", "mic_allow")
        await self.voice_settings(player, mic=True)
        await host_voice.send_bytes(OPUS_PREFIX + OPUS_AUDIO)
        await self.assert_audio(listener, "host", codec="opus")
        await self.assert_quiet(host_voice)
        await self.assert_quiet(listener)

    @patch("server.voice.VOICE_BATCH_SECONDS", 10)
    @patch("server.voice.MAX_BATCH_PACKETS", 2)
    async def test_batches_are_negotiated_and_exclude_the_recipient(self):
        _, alice_ticket = await self.join("alice")
        _, bob_ticket = await self.join("bob")
        _, legacy_ticket = await self.join("legacy")
        _, listener_ticket = await self.join("listener")
        alice = await self.voice(alice_ticket, batch=True)
        bob = await self.voice(bob_ticket, batch=True)
        legacy = await self.voice(legacy_ticket)
        listener = await self.voice(listener_ticket, batch=True)
        await self.voice_settings(alice, mic=True, listening=True)
        await self.voice_settings(bob, mic=True)
        await self.voice_settings(legacy, listening=True)
        await self.voice_settings(listener, listening=True)

        await alice.send_bytes(AUDIO)
        await self.assert_audio(legacy, "alice")
        await self.assert_audio(listener, "alice")
        await bob.send_bytes(AUDIO)
        await self.assert_audio(legacy, "bob")
        await alice.send_bytes(AUDIO)
        await self.assert_audio(legacy, "alice")

        bundle = await listener.receive(timeout=3)
        self.assertEqual(bundle.type, WSMsgType.BINARY)
        self.assertEqual(bundle.data, b"\0" + audio_record("bob") + audio_record("alice"))
        await self.assert_audio(alice, "bob")
        await self.assert_quiet(alice)

    @patch("server.voice.VOICE_BATCH_SECONDS", 10)
    @patch("server.voice.MAX_BATCH_PACKETS", 2)
    async def test_mic_lock_discards_pending_audio_after_reenable(self):
        host, host_ticket = await self.join("host")
        _, player_ticket = await self.join("player")
        _, listener_ticket = await self.join("listener")
        host_voice = await self.voice(host_ticket, batch=True)
        player = await self.voice(player_ticket, batch=True)
        listener = await self.voice(listener_ticket, batch=True)
        await self.voice_settings(host_voice, mic=True)
        await self.voice_settings(player, mic=True)
        await self.voice_settings(listener, listening=True)

        await host_voice.send_bytes(AUDIO)
        await self.assert_audio(listener, "host")
        await player.send_bytes(AUDIO)
        await self.voice_sync(player)
        await self.moderate(host, "player", "mic_off")
        await self.moderate(host, "player", "mic_allow")
        await self.voice_settings(player, mic=True)
        await host_voice.send_bytes(AUDIO)
        await self.assert_audio(listener, "host")
        await self.assert_quiet(listener)

    async def test_host_can_mute_chat_disable_audio_and_kick(self):
        # Starting the handshake first does not confer host privileges.
        bob_game, bob_ticket = await self.join("bob", track=False)
        alice_game, alice_ticket = await self.join("alice")
        state = await self.track(bob_game, "bob", ROOM)
        self.assertEqual(state["host_id"], "alice")
        alice, bob = [await self.voice(ticket) for ticket in (alice_ticket, bob_ticket)]

        await self.voice_settings(alice, listening=True)
        await self.voice_settings(bob, mic=True, listening=True)
        await bob.send_bytes(AUDIO)
        await self.assert_audio(alice, "bob")
        await self.moderate(bob_game, "alice", "mic_off", "host_only")
        await self.moderate(alice_game, "bob", "mute")
        await self.chat(bob_game, "muted")
        self.assertEqual((await self.event(bob_game, "phx_reply", ref="chat"))["response"], {"reason": "chat_muted"})

        await self.moderate(alice_game, "bob", "mic_off")
        locked = await self.event(bob_game, "room_moderation", match=lambda state: state["members"]["bob"]["mic_locked"])
        self.assertEqual(locked["members"]["bob"], {"muted": True, "mic_locked": True})
        await self.voice_settings(bob, mic=True, listening=True)
        await bob.send_bytes(AUDIO)
        await self.voice_sync(bob)
        await self.assert_quiet(alice)

        await self.voice_settings(alice, mic=True, listening=True)
        await alice.send_bytes(AUDIO)
        await self.assert_audio(bob, "alice")
        await bob_game.close()
        self.assertEqual((await bob.receive(timeout=3)).type, WSMsgType.CLOSE)
        await self.event(alice_game, "presence_state", match=lambda players: "bob" not in players)
        bob_game, bob_ticket = await self.join("bob", track=False)
        state = await self.track(bob_game, "bob", ROOM)
        self.assertEqual(state["members"]["bob"], {"muted": True, "mic_locked": True})
        bob = await self.voice(bob_ticket)

        await self.moderate(alice_game, "bob", "unmute")
        await self.chat(bob_game, "allowed")
        chat = await self.event(alice_game, "broadcast")
        self.assertEqual(chat["payload"]["m"], "allowed")
        await self.moderate(alice_game, "bob", "mic_allow")
        await self.voice_settings(bob, mic=True)
        await bob.send_bytes(AUDIO)
        await self.assert_audio(alice, "bob")

        await self.moderate(alice_game, "bob", "kick")
        async with asyncio.timeout(3):
            while (frame := await bob_game.receive()).type == WSMsgType.TEXT:
                pass
        self.assertEqual((frame.type, frame.data), (WSMsgType.CLOSE, KICKED_CODE))
        self.assertEqual((await bob.receive(timeout=3)).type, WSMsgType.CLOSE)
        await self.voice(bob_ticket, "invalid_voice_ticket")
        await self.join("bob", expected_reason="room_kicked")
        await self.join("bob", OTHER_ROOM)

    async def test_host_transfers_to_oldest_tracked_player(self):
        alice, _ = await self.join("alice")
        charlie, _ = await self.join("charlie", track=False)
        bob, _ = await self.join("bob")
        await self.track(charlie, "charlie", ROOM)
        await alice.close()
        await self.event(bob, "room_moderation", match=lambda state: state["host_id"] == "bob")
        await self.moderate(bob, "charlie", "mute")

    async def test_active_speakers_are_bounded_and_a_disabled_mic_releases_capacity(self):
        _, listener_ticket = await self.join("listener")
        listener = await self.voice(listener_ticket)
        await self.voice_settings(listener, listening=True)
        publishers = []
        for index in range(MAX_ACTIVE_SPEAKERS + 1):
            pid = f"speaker{index}"
            _, ticket = await self.join(pid)
            voice = await self.voice(ticket)
            await self.voice_settings(voice, mic=True)
            publishers.append((pid, voice))

        for pid, voice in publishers[:-1]:
            await voice.send_bytes(AUDIO)
            await self.assert_audio(listener, pid)

        pid, waiting = publishers[-1]
        await waiting.send_bytes(AUDIO)
        self.assertEqual(await waiting.receive_json(timeout=3), {"event": "voice_error", "reason": "voice_busy"})
        await self.voice_settings(publishers[0][1], mic=False)
        await waiting.send_bytes(AUDIO)
        await self.assert_audio(listener, pid)
