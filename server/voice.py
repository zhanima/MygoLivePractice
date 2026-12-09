"""Room-owned moderation and bounded live voice forwarding."""

import asyncio
import json
import secrets
from collections import deque
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field

from aiohttp import WSCloseCode, WSMsgType, web


VOICE_CAPABILITY = "voice_v1"
KICKED_CODE = 4003
VOICE_FRAME_BYTES = 324  # 640 mono samples at 16 kHz (40 ms), with an IMA ADPCM header.
OPUS_PREFIX = b"OPUS"
MAX_OPUS_PACKET_BYTES = 512
ADPCM_CODEC = "adpcm"
OPUS_CODEC = "opus"
MAX_ACTIVE_SPEAKERS = 8
SPEAKER_IDLE_SECONDS = 0.25
MAX_MODERATION_RECORDS = 256
MEDIA_RATE = 35
MEDIA_BURST = 16
VOICE_BATCH_SECONDS = 0.008
MAX_BATCH_PACKETS = 16
MAX_OUTGOING_FRAMES = 8
MAX_PACKET_AGE = 0.120


@dataclass(slots=True)
class _Restriction:
    muted: bool = False
    mic_locked: bool = False
    kicked: bool = False


@dataclass(slots=True)
class _Room:
    members: dict[str, "_Member"] = field(default_factory=dict)
    players: dict[str, "_Member"] = field(default_factory=dict)
    restrictions: dict[str, _Restriction] = field(default_factory=dict)
    listeners: dict[str, "_VoiceConnection"] = field(default_factory=dict)
    batch_listeners: dict[str, "_VoiceConnection"] = field(default_factory=dict)
    speakers: dict[str, float] = field(default_factory=dict)
    pending_audio: list["_AudioPacket"] = field(default_factory=list)
    audio_timer: asyncio.TimerHandle | None = None
    mic_epoch: int = 0
    codec: str = ADPCM_CODEC

    @property
    def host_id(self) -> str | None:
        return next(iter(self.players), None)


@dataclass(slots=True)
class _Member:
    room: _Room
    pid: str
    prefix: bytes
    notify: Callable[[str, dict], None]
    close_game: Callable[[], Awaitable[bool]]
    ticket: str | None = None
    voice: "_VoiceConnection | None" = None


@dataclass(frozen=True, slots=True)
class _AudioPacket:
    source: "_VoiceConnection"
    generation: int
    received: float
    wire: bytes
    opus: bool = False

    def playable(self, cutoff: float) -> bool:
        return self.received >= cutoff and self.source.mic_generation == self.generation


def _encode_audio(packets: tuple[_AudioPacket, ...]) -> bytes:
    if packets[0].opus:
        # Player IDs are at most 48 bytes. Opus records include a payload length.
        return b"\xfe" + b"".join(packet.wire for packet in packets)
    if len(packets) == 1:
        return packets[0].wire
    # Player IDs are nonempty, so a zero length can mark a bundle.
    return b"\0" + b"".join(packet.wire for packet in packets)


@dataclass(frozen=True, slots=True)
class _AudioFrame:
    packets: tuple[_AudioPacket, ...]
    mic_epoch: int
    wire: bytes

    @classmethod
    def create(cls, packets: tuple[_AudioPacket, ...], mic_epoch: int) -> "_AudioFrame":
        return cls(packets, mic_epoch, _encode_audio(packets))

    def payload(self, mic_epoch: int, cutoff: float) -> bytes | None:
        if self.mic_epoch == mic_epoch and self.packets[0].received >= cutoff:
            return self.wire
        # Recheck each source only if a microphone stopped or the buffer aged.
        packets = tuple(packet for packet in self.packets if packet.playable(cutoff))
        return _encode_audio(packets) if packets else None


@dataclass(slots=True)
class _VoiceConnection:
    member: _Member
    socket: web.WebSocketResponse
    last_packet: float
    batching: bool = False
    opus_enabled: bool = False
    announced_codec: str | None = None
    outgoing: deque[_AudioFrame] = field(default_factory=lambda: deque(maxlen=MAX_OUTGOING_FRAMES))
    wake_writer: asyncio.Event = field(default_factory=asyncio.Event)
    mic: bool = False
    mic_generation: int = 0
    listening: bool = False
    tokens: float = MEDIA_BURST
    next_busy_notice: float = 0

    def admit(self, now: float) -> bool:
        self.tokens = min(MEDIA_BURST, self.tokens + (now - self.last_packet) * MEDIA_RATE)
        self.last_packet = now
        if self.tokens < 1:
            return False
        self.tokens -= 1
        return True

    def send(self, frame: _AudioFrame) -> None:
        self.outgoing.append(frame)
        if len(self.outgoing) == 1:
            self.wake_writer.set()

    async def write_messages(self) -> None:
        room = self.member.room
        now = asyncio.get_running_loop().time
        try:
            while True:
                await self.wake_writer.wait()
                async with asyncio.timeout(2):
                    while True:
                        codec = room.codec
                        if self.announced_codec is not None and self.announced_codec != codec:
                            await self.socket.send_json({"event": "voice_codec", "codec": codec})
                            self.announced_codec = codec
                            continue
                        if not self.outgoing:
                            break
                        frame = self.outgoing.popleft()
                        payload = frame.payload(room.mic_epoch, now() - MAX_PACKET_AGE)
                        if payload is not None:
                            await self.socket.send_bytes(payload)
                self.wake_writer.clear()
        except (OSError, TimeoutError):
            await self.socket.close(code=WSCloseCode.GOING_AWAY, drain=False)


class VoiceRelay:
    def __init__(self) -> None:
        self._rooms: dict[str, _Room] = {}
        self._tickets: dict[str, _Member] = {}
        self._closing: set[asyncio.Task] = set()

    def register(
        self,
        topic: str,
        pid: str,
        *,
        notify: Callable[[str, dict], None],
        close_game: Callable[[], Awaitable[bool]],
        voice_enabled: bool,
    ) -> str | None:
        room = self._rooms.setdefault(topic, _Room())
        encoded_id = pid.encode("ascii")
        member = _Member(room, pid, bytes([len(encoded_id)]) + encoded_id, notify, close_game)
        room.members[pid] = member
        if voice_enabled:
            member.ticket = secrets.token_hex(24)
            self._tickets[member.ticket] = member
        return member.ticket

    def player_joined(self, topic: str, pid: str) -> None:
        room = self._rooms[topic]
        member = room.members[pid]
        room.players[pid] = member
        if room.host_id == pid:
            room.restrictions.pop(pid, None)
            self._publish(room)
        elif pid in room.restrictions:
            self._publish(room)
        elif member.ticket is not None:
            member.notify("room_moderation", self._state(room))

    def player_left(self, topic: str, pid: str) -> None:
        room = self._rooms[topic]
        was_host = room.host_id == pid
        member = room.members.pop(pid)
        tracked = room.players.pop(pid, None) is not None
        if member.ticket is not None:
            self._tickets.pop(member.ticket, None)
        self._disconnect_voice(member)
        if not room.members:
            del self._rooms[topic]
        elif was_host:
            if room.host_id is not None:
                room.restrictions.pop(room.host_id, None)
            self._publish(room)
        elif tracked and pid in room.restrictions:
            self._publish(room)

    def host_id(self, topic: str) -> str | None:
        room = self._rooms.get(topic)
        return room.host_id if room else None

    def is_kicked(self, topic: str, pid: str) -> bool:
        room = self._rooms.get(topic)
        restriction = room.restrictions.get(pid) if room else None
        return restriction is not None and restriction.kicked

    def chat_muted(self, topic: str, pid: str) -> bool:
        restriction = self._rooms[topic].restrictions.get(pid)
        return restriction is not None and restriction.muted

    def moderate(self, topic: str, actor: str, payload: dict) -> str | None:
        room = self._rooms[topic]
        if room.host_id != actor:
            return "host_only"
        pid = payload.get("pid")
        action = payload.get("action")
        if (
            not isinstance(pid, str)
            or pid == actor
            or pid not in room.players
            or action not in ("kick", "mute", "unmute", "mic_off", "mic_allow")
            or self.is_kicked(topic, pid)
        ):
            return "invalid_moderation"

        restriction = room.restrictions.get(pid)
        if restriction is None:
            if action in ("unmute", "mic_allow"):
                return None
            if len(room.restrictions) >= MAX_MODERATION_RECORDS:
                return "moderation_limit"
            restriction = room.restrictions[pid] = _Restriction()

        member = room.players[pid]
        if action == "kick":
            restriction.kicked = True
            self._disconnect_voice(member)
            if member.ticket is not None:
                member.notify("room_kicked", {})
            self._schedule_close(member.close_game())
        elif action in ("mute", "unmute"):
            restriction.muted = action == "mute"
        else:
            restriction.mic_locked = action == "mic_off"
            if restriction.mic_locked and member.voice is not None:
                self._stop_mic(member.voice)

        if not (restriction.muted or restriction.mic_locked or restriction.kicked):
            del room.restrictions[pid]
        self._publish(room)
        return None

    async def shutdown(self) -> None:
        await asyncio.gather(*tuple(self._closing), return_exceptions=True)

    @staticmethod
    def _state(room: _Room) -> dict:
        restrictions = {
            pid: {"muted": restriction.muted, "mic_locked": restriction.mic_locked}
            for pid, restriction in room.restrictions.items()
            if pid in room.players and (restriction.muted or restriction.mic_locked)
        }
        return {"host_id": room.host_id, "members": restrictions}

    def _publish(self, room: _Room) -> None:
        state = self._state(room)
        for pid, member in room.players.items():
            restriction = room.restrictions.get(pid)
            if member.ticket is not None and not (restriction and restriction.kicked):
                member.notify("room_moderation", state)

    def _schedule_close(self, close: Awaitable[bool]) -> None:
        async def close_safely() -> None:
            try:
                await close
            except (OSError, TimeoutError):
                pass

        task = asyncio.create_task(close_safely())
        self._closing.add(task)
        task.add_done_callback(self._closing.discard)

    @staticmethod
    def _stop_mic(connection: _VoiceConnection) -> None:
        if connection.mic:
            connection.mic_generation += 1
            connection.member.room.mic_epoch += 1
        connection.mic = False
        connection.member.room.speakers.pop(connection.member.pid, None)

    @staticmethod
    def _update_codec(room: _Room) -> None:
        voices = [member.voice for member in room.members.values() if member.voice is not None]
        codec = OPUS_CODEC if voices and all(voice.opus_enabled for voice in voices) else ADPCM_CODEC
        if codec == room.codec:
            return
        room.codec = codec
        room.pending_audio.clear()
        if room.audio_timer is not None:
            room.audio_timer.cancel()
            room.audio_timer = None
        # Discard queued media before informing the browsers about the new codec.
        for voice in voices:
            voice.outgoing.clear()
            if voice.announced_codec is not None:
                voice.wake_writer.set()

    def _detach(self, connection: _VoiceConnection) -> None:
        member = connection.member
        if member.voice is connection:
            member.voice = None
            member.room.listeners.pop(member.pid, None)
            member.room.batch_listeners.pop(member.pid, None)
            self._stop_mic(connection)
            connection.listening = False
            connection.outgoing.clear()
            self._update_codec(member.room)

    def _disconnect_voice(self, member: _Member) -> None:
        connection = member.voice
        if connection is not None:
            self._detach(connection)
            self._schedule_close(connection.socket.close(code=WSCloseCode.GOING_AWAY, drain=False))

    def _set_controls(self, connection: _VoiceConnection, message: str) -> None:
        try:
            data = json.loads(message)
        except (ValueError, RecursionError):
            return
        if not isinstance(data, dict) or data.get("event") != "voice_settings":
            return
        payload = data.get("payload")
        if not isinstance(payload, dict):
            return
        mic = payload.get("mic")
        listening = payload.get("listening")
        if not isinstance(mic, bool) or not isinstance(listening, bool):
            return

        member = connection.member
        room = member.room
        if connection.opus_enabled and payload.get("opus") is False:
            connection.opus_enabled = False
            self._update_codec(room)
        restriction = room.restrictions.get(member.pid)
        if mic and not (restriction and restriction.mic_locked):
            connection.mic = True
        else:
            self._stop_mic(connection)
        listeners = room.batch_listeners if connection.batching else room.listeners
        connection.listening = listening
        if listening:
            if connection.batching and member.pid not in listeners and room.pending_audio:
                # Audio already received belongs to the previous listener set.
                self._flush_audio(room)
            listeners[member.pid] = connection
        else:
            listeners.pop(member.pid, None)
            connection.outgoing.clear()

    @staticmethod
    def _flush_audio(room: _Room) -> None:
        if room.audio_timer is not None:
            room.audio_timer.cancel()
            room.audio_timer = None
        if not room.batch_listeners:
            room.pending_audio.clear()
            return
        cutoff = asyncio.get_running_loop().time() - MAX_PACKET_AGE
        packets = tuple(packet for packet in room.pending_audio if packet.playable(cutoff))
        room.pending_audio.clear()
        if not packets:
            return
        frame = _AudioFrame.create(packets, room.mic_epoch)
        senders = {packet.source.member.pid for packet in packets}
        for pid, target in room.batch_listeners.items():
            if pid not in senders:
                target.send(frame)
                continue
            others = tuple(packet for packet in packets if packet.source.member.pid != pid)
            if others:
                target.send(_AudioFrame.create(others, room.mic_epoch))

    async def _relay_frame(self, connection: _VoiceConnection, audio: bytes, now: float) -> None:
        if not connection.mic:
            return
        member = connection.member
        room = member.room
        opus = room.codec == OPUS_CODEC
        if opus:
            size = len(audio) - len(OPUS_PREFIX)
            if not 0 < size <= MAX_OPUS_PACKET_BYTES or not audio.startswith(OPUS_PREFIX):
                return
            wire = member.prefix + size.to_bytes(2, "little") + audio[len(OPUS_PREFIX):]
        else:
            if len(audio) != VOICE_FRAME_BYTES or audio[2] > 88 or audio[3] != 0:
                return
            wire = member.prefix + audio
        listeners = len(room.listeners) + len(room.batch_listeners)
        if listeners == 0 or (listeners == 1 and connection.listening):
            return
        speakers = room.speakers
        for pid, last_frame in tuple(speakers.items()):
            if now - last_frame > SPEAKER_IDLE_SECONDS:
                del speakers[pid]
        if member.pid not in speakers and len(speakers) >= MAX_ACTIVE_SPEAKERS:
            if now >= connection.next_busy_notice:
                connection.next_busy_notice = now + 2
                async with asyncio.timeout(2):
                    await connection.socket.send_json({"event": "voice_error", "reason": "voice_busy"})
            return

        speakers[member.pid] = now
        packet = _AudioPacket(connection, connection.mic_generation, now, wire, opus)
        immediate_batch = bool(room.batch_listeners) and len(speakers) == 1 and not room.pending_audio
        if room.listeners or immediate_batch:
            frame = _AudioFrame.create((packet,), room.mic_epoch)
            for pid, target in room.listeners.items():
                if pid != member.pid:
                    target.send(frame)
            if immediate_batch:
                for pid, target in room.batch_listeners.items():
                    if pid != member.pid:
                        target.send(frame)
        if room.batch_listeners and not immediate_batch:
            room.pending_audio.append(packet)
            if len(room.pending_audio) >= MAX_BATCH_PACKETS:
                self._flush_audio(room)
            elif room.audio_timer is None:
                room.audio_timer = asyncio.get_running_loop().call_at(now + VOICE_BATCH_SECONDS, self._flush_audio, room)

    async def handle(self, socket: web.WebSocketResponse, join: dict) -> None:
        payload = join.get("payload")
        ticket = payload.get("ticket") if isinstance(payload, dict) else None
        member = self._tickets.get(ticket) if isinstance(ticket, str) else None
        if member is None or member.pid not in member.room.players:
            await socket.send_json({"event": "voice_error", "reason": "invalid_voice_ticket"})
            return
        restriction = member.room.restrictions.get(member.pid)
        if restriction is not None and restriction.kicked:
            await socket.send_json({"event": "voice_error", "reason": "invalid_voice_ticket"})
            return
        if member.voice is not None:
            await socket.send_json({"event": "voice_error", "reason": "voice_in_use"})
            return

        codecs = payload.get("codecs")
        negotiated = isinstance(codecs, list) and ADPCM_CODEC in codecs
        loop = asyncio.get_running_loop()
        connection = _VoiceConnection(
            member, socket, loop.time(),
            batching=payload.get("batch") is True,
            opus_enabled=negotiated and OPUS_CODEC in codecs,
        )
        member.voice = connection
        self._update_codec(member.room)
        ready = {"event": "voice_ready"}
        if negotiated:
            connection.announced_codec = ready["codec"] = member.room.codec
        writer = None
        try:
            await socket.send_json(ready)
            writer = asyncio.create_task(connection.write_messages())
            async for message in socket:
                if member.voice is not connection:
                    break
                now = loop.time()
                if not connection.admit(now):
                    await socket.close(code=WSCloseCode.POLICY_VIOLATION, drain=False)
                    break
                if message.type == WSMsgType.TEXT:
                    self._set_controls(connection, message.data)
                elif message.type == WSMsgType.BINARY:
                    await self._relay_frame(connection, message.data, now)
        finally:
            self._detach(connection)
            if writer is not None:
                writer.cancel()
                await asyncio.gather(writer, return_exceptions=True)
