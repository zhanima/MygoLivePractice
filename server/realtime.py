"""Relay the room protocol used by the browser's multiplayer mode."""

import asyncio
import json
import math
import re
from collections import deque
from dataclasses import dataclass, field
from urllib.parse import urlsplit

from aiohttp import WSCloseCode, WSMsgType, web

from .media import MEDIA_CAPABILITY, RoomMedia, now_ms
from .voice import KICKED_CODE, VOICE_CAPABILITY, VoiceRelay

ROOM_CODE = re.compile(r"[a-z0-9]{4,12}")
PLAYER_ID = re.compile(r"[A-Za-z0-9_-]{1,48}")
TOPIC_PREFIX = "realtime:live_room_"
DEFAULT_MAX_ROOM_PLAYERS = 20
MAX_CONNECTIONS = 256
MAX_FRAME_BYTES = 8 * 1024
MAX_PRESENCE_BYTES = 1024
JOIN_TIMEOUT = 10
MAX_OUTGOING_FRAMES = 32
MAX_ACTIONS_PER_BATCH = 16
MAX_BATCH_PAYLOAD_BYTES = 32 * 1024
ACTION_BATCH_MIN_PLAYERS = 32
ACTION_BATCH_WINDOW = 0.004
READ_BURST = 16
WRITE_BURST = 8
CIRCLE_CAPABILITY = "circle_v1"
CIRCLE_AUTH_CAPABILITY = "circle_v2"
CIRCLE_CAPABILITIES = frozenset({CIRCLE_CAPABILITY, CIRCLE_AUTH_CAPABILITY})
CAPABILITIES = frozenset(
    {"action_batch", "roster_delta", MEDIA_CAPABILITY, VOICE_CAPABILITY, CIRCLE_CAPABILITY, CIRCLE_AUTH_CAPABILITY}
)
CIRCLE_MAX = 19
CIRCLE_ACK_LIMIT = 32
CIRCLE_REQUEST_MEMORY = 128
CIRCLE_OPS = frozenset({"open", "join", "arrived", "leave", "add", "dissolve", "swayStart", "swayTap", "swayJoin", "swayLeave", "swayStop"})
SWAY_BASE_SPEED = 5.2
SWAY_MIN_SPEED = 4.6
SWAY_MAX_SPEED = 14.5
SWAY_SLOW_AFTER = .68
SWAY_MAX_QUEUE = math.tau * 3

def _sway_segment(speed, seconds, drag):
    braking = min(seconds, max(0, math.log(speed / SWAY_MIN_SPEED) / drag))
    return (speed * -math.expm1(-drag * braking) / drag + SWAY_MIN_SPEED * (seconds - braking),
            max(SWAY_MIN_SPEED, speed * math.exp(-drag * braking)))

def _sway_sample(sway, now):
    dt = max(0, (now - sway["tick"]) / 1000)
    p1, v1 = _sway_segment(sway["speed"], min(dt, SWAY_SLOW_AFTER), .42)
    p2, v2 = _sway_segment(v1, max(0, dt - SWAY_SLOW_AFTER), 2.2)
    return sway["phase"] + p1 + p2, v2

def _sway_tap(sway, pid, now):
    if not sway:
        at = now + 100
        out = {"owner": pid, "at": at, "tick": at, "lastTap": now, "phase": 0,
               "speed": SWAY_BASE_SPEED, "end": math.tau, "yes": [pid], "arrivals": []}
    else:
        phase, speed = _sway_sample(sway, now)
        dt = (now - sway["lastTap"]) / 1000
        target = min(SWAY_MAX_SPEED, max(SWAY_MIN_SPEED, 1.85 / max(.13, dt) + 1.2)) if dt < 1.3 else 5.6
        speed = min(SWAY_MAX_SPEED, speed * .5 + target * .5 + .45)
        end = min(phase + SWAY_MAX_QUEUE, max(sway["end"], math.ceil((phase + math.tau * 1.1) / math.tau) * math.tau))
        out = {**sway, "tick": max(now,sway["at"]), "lastTap": now, "phase": phase,
               "speed": speed, "end": end}
    lo, hi = 0, (out["end"] - out["phase"]) / SWAY_MIN_SPEED + .01
    for _ in range(24):
        mid = (lo + hi) / 2
        if _sway_sample(out, out["tick"] + mid * 1000)[0] < out["end"]:
            lo = mid
        else:
            hi = mid
    out["until"] = out["tick"] + hi * 1000
    return out
CIRCLE_DENY_REASONS = frozenset({
    "circle_exists", "stale_circle", "not_owner", "not_member", "circle_full", "invalid_intent",
})
ARRIVAL_KEYS = frozenset({"at", "angle", "x", "z", "distance", "finish"})

def _number(value):
    return type(value) in (int, float) and abs(value) < 2**53


def _identifier(value):
    return isinstance(value, str) and 0 < len(value) <= 80


def _arrival(value):
    return isinstance(value, dict) and set(value) == ARRIVAL_KEYS and all(_number(v) for v in value.values())


def _motion(value):
    if value is None:
        return True
    if not isinstance(value, dict) or set(value) - {"at", "start", "bpm", "id", "next", "circleId"}:
        return False
    return (
        all(_number(value.get(key)) for key in ("at", "start", "bpm"))
        and 45 <= value["bpm"] <= 300
        and all(value.get(key) is None or _identifier(value[key]) for key in ("id", "next", "circleId"))
    )


def _circle_sway(value):
    if value is None:
        return True
    if not isinstance(value, dict) or set(value) != {"owner", "at", "until", "tick", "lastTap", "phase", "speed", "end", "yes", "arrivals"}:
        return False
    return (
        _identifier(value["owner"])
        and all(_number(value[key]) for key in ("at", "until", "tick", "lastTap", "phase", "speed", "end"))
        and value["at"] <= value["tick"] < value["until"] <= value["tick"] + 4500
        and SWAY_MIN_SPEED <= value["speed"] <= SWAY_MAX_SPEED
        and 0 <= value["phase"] < value["end"]
        and all(isinstance(value[key], list) and len(value[key]) <= MAX_CONNECTIONS
                and all(map(_identifier, value[key])) for key in ("yes", "arrivals"))
    )


def _circle_round(value):
    if value is None:
        return True
    if not isinstance(value, dict) or type(value.get("rev")) is not int or not _number(value["rev"]):
        return False
    if not _identifier(value.get("by")):
        return False
    fields = {"id", "rev", "by", "acks"}
    acks = value.get("acks", [])
    if not isinstance(acks, list) or len(acks) > 32 or not all(map(_identifier, acks)):
        return False
    if value.get("id") is None:
        return set(value) <= fields

    fields |= {"owner", "name", "members", "count", "spawns", "arrivals", "run", "runOwner", "baseline", "walking", "sway"}
    if set(value) - fields or not all(_identifier(value.get(key)) for key in ("id", "owner", "name", "runOwner")):
        return False
    for key in ("members", "walking"):
        members = value.get(key, [])
        if not isinstance(members, list) or len(members) > MAX_CONNECTIONS or not all(map(_identifier, members)):
            return False
    if not _circle_sway(value.get("sway")):
        return False
    count, spawns, arrivals = value.get("count"), value.get("spawns"), value.get("arrivals", [])
    if type(count) is not int or not 0 <= count <= 19 or not isinstance(spawns, list):
        return False
    if len(spawns) != count or not all(map(_number, spawns)) or not isinstance(arrivals, list) or len(arrivals) > count:
        return False
    return (
        all(plan is None or _arrival(plan) for plan in arrivals)
        and _motion(value.get("run"))
        and _number(value.get("baseline"))
    )


def _valid_action(data, capabilities):
    slots = {"wmotion": ("motion", _motion), "cstate": ("round", _circle_round), "crecover": ("round", _circle_round)}
    if not (capabilities & CIRCLE_CAPABILITIES) or data.get("k") not in slots:
        return _scalar_fields(data)
    key, validate = slots[data["k"]]
    return key in data and validate(data[key]) and _scalar_fields({k: v for k, v in data.items() if k != key})


def _same_origin(request: web.Request) -> bool:
    origins = request.headers.getall("Origin", [])
    if len(origins) != 1:
        return False

    try:
        origin = urlsplit(origins[0])
        return (
            origin.scheme in {"http", "https"}
            and origin.netloc.lower() == request.host.lower()
            and origin.hostname is not None
            and origin.username is None
            and not (origin.path or origin.query or origin.fragment)
        )
    except ValueError:
        return False


def _finite_float(value: str) -> float:
    number = float(value)
    if not math.isfinite(number):
        raise ValueError("expected a finite JSON number")
    return number


def _decode(message: str) -> dict | None:
    try:
        data = json.loads(message, parse_float=_finite_float, parse_constant=_finite_float)
    except (ValueError, RecursionError):
        return None
    return data if isinstance(data, dict) else None


def _json_bytes(data: dict) -> bytes:
    return json.dumps(data, ensure_ascii=True, separators=(",", ":")).encode("ascii")


def _encode(topic: str, event: str, payload: dict, ref: str | None = None) -> bytes:
    return _json_bytes({"topic": topic, "event": event, "payload": payload, "ref": ref})


def _room_frame_prefix(topic: str, event: bytes) -> bytes:
    # Room topics are validated before use, and callers supply fixed event names.
    return b'{"topic":"' + topic.encode("ascii") + b'","event":"' + event + b'"'


def _scalar_fields(data: dict) -> bool:
    return all(
        value is None
        or isinstance(value, (str, bool))
        or (isinstance(value, (int, float)) and abs(value) < 2**53)
        for value in data.values()
    )


def _valid_presence(data: dict, capabilities: frozenset[str]) -> bool:
    if not (capabilities & CIRCLE_CAPABILITIES):
        return _scalar_fields(data) and len(json.dumps(data)) <= MAX_PRESENCE_BYTES
    metadata = {k: v for k, v in data.items() if k not in {"round", "motion"}}
    return (
        _scalar_fields(metadata)
        and len(json.dumps(metadata)) <= MAX_PRESENCE_BYTES
        and _circle_round(data.get("round"))
        and _motion(data.get("motion"))
    )


def _reply(
    topic: str,
    ref: str,
    reason: str | None = None,
    *,
    max_players: int | None = None,
    capabilities: frozenset[str] = frozenset(),
    voice_ticket: str | None = None,
) -> bytes:
    if reason is not None:
        payload = {"status": "error", "response": {"reason": reason}}
    else:
        response = {}
        if max_players is not None:
            response["max_players"] = max_players
        if capabilities:
            response["capabilities"] = sorted(capabilities)
        if voice_ticket is not None:
            response["voice_ticket"] = voice_ticket
        payload = {"status": "ok", "response": response}
    return _encode(topic, "phx_reply", payload, ref)


@dataclass(frozen=True, slots=True)
class _Action:
    payload: bytes
    single_frame: bytes

    @classmethod
    def encode(cls, topic: str, data: dict) -> "_Action":
        payload = _json_bytes(data)
        # Serialize once per action and reuse it in either wire format.
        prefix = _room_frame_prefix(topic, b"broadcast")
        frame = (
            prefix + b',"payload":{"type":"broadcast","event":"act","payload":'
            + payload + b'},"ref":null}'
        )
        return cls(payload, frame)


@dataclass(slots=True)
class _ActionBatch:
    actions: list[_Action]
    payload_size: int

    def append(self, action: _Action) -> bool:
        size = self.payload_size + 1 + len(action.payload)
        if len(self.actions) == MAX_ACTIONS_PER_BATCH or size > MAX_BATCH_PAYLOAD_BYTES:
            return False
        self.actions.append(action)
        self.payload_size = size
        return True

    def encode(self, prefix: bytes) -> bytes:
        return prefix + b",".join(action.payload for action in self.actions) + b']},"ref":null}'


@dataclass(slots=True)
class _Peer:
    socket: web.WebSocketResponse
    transport: asyncio.Transport | None
    capabilities: frozenset[str] = frozenset()
    batch_prefix: bytes | None = None
    outgoing: deque[bytes | _Action | _ActionBatch] = field(default_factory=deque)
    ready: asyncio.Event = field(default_factory=asyncio.Event)
    presence: dict | None = None

    def abort(self) -> None:
        if self.transport is not None:
            self.transport.abort()

    def send(self, message: bytes) -> None:
        self._enqueue(message, defer=False)

    def _enqueue(self, message: bytes | _Action, *, defer: bool) -> None:
        if len(self.outgoing) >= MAX_OUTGOING_FRAMES:
            self.abort()
            return
        self.outgoing.append(message)
        if not defer:
            self.ready.set()

    def send_action(self, action: _Action, *, defer: bool = False) -> None:
        if self.batch_prefix is None:
            self.send(action.single_frame)
            return
        # A control frame is an ordering barrier. Only extend the queued tail.
        tail = self.outgoing[-1] if self.outgoing else None
        if isinstance(tail, _ActionBatch) and tail.append(action):
            return
        if isinstance(tail, _Action):
            size = len(tail.payload) + 1 + len(action.payload)
            if size <= MAX_BATCH_PAYLOAD_BYTES:
                self.outgoing[-1] = _ActionBatch([tail, action], size)
                return
        self._enqueue(action, defer=defer)

    async def write_messages(self) -> None:
        try:
            while True:
                await self.ready.wait()
                while self.outgoing:
                    for _ in range(min(WRITE_BURST, len(self.outgoing))):
                        item = self.outgoing.popleft()
                        if isinstance(item, _ActionBatch):
                            assert self.batch_prefix is not None
                            item = item.encode(self.batch_prefix)
                        elif isinstance(item, _Action):
                            item = item.single_frame
                        await self.socket.send_frame(item, WSMsgType.TEXT)
                    if self.outgoing:
                        await asyncio.sleep(0)
                self.ready.clear()
        except OSError:
            self.abort()


@dataclass(slots=True)
class _Circle:
    """Authoritative 開圈 session for one room.

    ``round`` uses the same JSON shape the client already renders. ``rev`` is
    monotonic across the whole room so a stale snapshot can never win, and
    ``requests`` remembers committed intent ids for idempotent retries.
    """

    round: dict | None = None
    rev: int = 0
    requests: dict[str, int] = field(default_factory=dict)
    last_motion_src_at: float = -math.inf


@dataclass(slots=True)
class _Room:
    peers: dict[str, _Peer] = field(default_factory=dict)
    media: RoomMedia = field(default_factory=RoomMedia)
    circle: _Circle = field(default_factory=_Circle)
    seq: dict[str, int] = field(default_factory=dict)
    next_seq: int = 0
    last_action: float = -math.inf
    action_flush: asyncio.TimerHandle | None = None

    @property
    def player_count(self) -> int:
        return sum(peer.presence is not None for peer in self.peers.values())

    def broadcast_action(self, sender: _Peer, action: _Action) -> None:
        if len(self.peers) >= ACTION_BATCH_MIN_PLAYERS:
            loop = asyncio.get_running_loop()
            now = loop.time()
            if self.action_flush is None and now - self.last_action <= ACTION_BATCH_WINDOW:
                self.action_flush = loop.call_later(ACTION_BATCH_WINDOW, self.flush_actions)
            self.last_action = now
        defer = self.action_flush is not None
        for peer in self.peers.values():
            if peer is not sender:
                peer.send_action(action, defer=defer)

    def flush_actions(self) -> None:
        self.action_flush = None
        for peer in self.peers.values():
            if peer.batch_prefix is not None and peer.outgoing:
                peer.ready.set()


class RoomRelay:
    def __init__(
        self, max_room_players: int = DEFAULT_MAX_ROOM_PLAYERS, *, song_files: frozenset[str] = frozenset()
    ) -> None:
        if not 1 <= max_room_players <= MAX_CONNECTIONS:
            raise ValueError(f"Room capacity must be between 1 and {MAX_CONNECTIONS}")
        self._max_room_players = max_room_players
        self._song_files = song_files
        self._rooms: dict[str, _Room] = {}
        self._pending_sockets: set[web.WebSocketResponse] = set()
        self._game_sockets: set[web.WebSocketResponse] = set()
        self._voice_sockets: set[web.WebSocketResponse] = set()
        self.voice = VoiceRelay()

    def active_rooms(self) -> list[dict[str, str | int]]:
        rooms = []
        for topic, room in sorted(self._rooms.items()):
            players = room.player_count
            if players:
                rooms.append({
                    "code": topic.removeprefix(TOPIC_PREFIX),
                    "players": players,
                    "max_players": self._max_room_players,
                })
        return rooms

    def room_video_state(self, code: str) -> dict | None:
        room = self._rooms.get(f"{TOPIC_PREFIX}{code}")
        if room is None:
            return None
        return {"video": room.media.video, "now": now_ms()}

    async def shutdown(self, _app: web.Application) -> None:
        sockets = self._pending_sockets | self._game_sockets | self._voice_sockets
        await asyncio.gather(
            *(socket.close(code=WSCloseCode.GOING_AWAY) for socket in sockets),
            return_exceptions=True,
        )
        await self.voice.shutdown()

    def _publish_presence(
        self,
        topic: str,
        room: _Room,
        *,
        upsert: dict | None = None,
        remove: str | None = None,
        snapshot_for: _Peer | None = None,
    ) -> None:
        snapshot = delta = None
        peers = room.peers
        for peer in peers.values():
            if "roster_delta" not in peer.capabilities or peer is snapshot_for:
                if snapshot is None:
                    presences = {
                        pid: {"metas": [member.presence]}
                        for pid, member in peers.items()
                        if member.presence is not None
                    }
                    host = presences.get(self.voice.host_id(topic))
                    video = room.media.legacy_vod()
                    if host is not None and video is not None:
                        # The older protocol used the host's presence for late VOD joins.
                        host["metas"] = [{**host["metas"][0], "rv": video}]
                    snapshot = _encode(topic, "presence_state", presences)
                peer.send(snapshot)
            elif peer.presence is not None:
                if delta is None:
                    delta = _encode(topic, "players_delta", {
                        "upserts": [] if upsert is None else [upsert],
                        "removes": [] if remove is None else [remove],
                        "host_id": self.voice.host_id(topic),
                        "count": room.player_count,
                        "max_players": self._max_room_players,
                    })
                peer.send(delta)

    def _publish_media(self, topic: str, room: _Room, *, new_peer: _Peer | None = None) -> None:
        peers = (new_peer,) if new_peer is not None else room.peers.values()
        message = None
        for peer in peers:
            if peer.presence is not None and MEDIA_CAPABILITY in peer.capabilities:
                if message is None:
                    message = _encode(topic, "room_media_state", room.media.snapshot(self.voice.host_id(topic)))
                peer.send(message)

    def _set_media(self, topic: str, pid: str, peer: _Peer, payload: dict) -> str | None:
        if self.voice.host_id(topic) != pid:
            return "host_only"
        kind = payload.get("kind")
        room = self._rooms[topic]
        if "media" not in payload or not room.media.update(kind, payload["media"], self._song_files):
            return "invalid_media"
        self._publish_media(topic, room)

        video = room.media.legacy_vod() if kind == "video" else None
        if video is not None:
            action = None
            for other in room.peers.values():
                if other is not peer and MEDIA_CAPABILITY not in other.capabilities:
                    if action is None:
                        action = _Action.encode(topic, {
                            **video, "dm": int(video["dm"]), "k": "vs", "f": pid,
                            "by": peer.presence.get("n", ""), "cd": max(1, video["at"] - now_ms()),
                        })
                    other.send_action(action)
        return None

    # --- 開圈 (circle) authoritative state ---------------------------------
    # The browser keeps rendering the ring, NPCs and seats; this process keeps
    # the single copy of the session so two openers can never fork a circle and
    # late joiners or reconnects get one snapshot instead of a client race.

    def _circle_send(self, topic: str, room: _Room, payload: dict, *, only: _Peer | None = None) -> None:
        action = _Action.encode(topic, payload)
        peers = (only,) if only is not None else room.peers.values()
        for peer in peers:
            if peer is not None and peer.presence is not None:
                peer.send_action(action)

    def _circle_publish(self, topic: str, room: _Room, *, only: _Peer | None = None) -> None:
        round_state = room.circle.round
        if round_state is not None:
            self._circle_send(
                topic, room, {"f": "server", "k": "cstate", "round": round_state, "now": now_ms()}, only=only,
            )

    def _circle_deny(self, topic: str, room: _Room, peer: _Peer, reason: str, request) -> None:
        self._circle_send(
            topic, room,
            {"f": "server", "k": "cdeny", "reason": reason, "request": request if isinstance(request, str) else ""},
            only=peer,
        )

    def _circle_commit(self, topic: str, room: _Room, round_state: dict, request: str | None) -> None:
        circle = room.circle
        circle.rev += 1
        round_state["rev"] = circle.rev
        round_state["by"] = "server"
        if request is not None:
            acks = [ack for ack in (round_state.get("acks") or []) if ack != request]
            round_state["acks"] = (acks + [request])[-CIRCLE_ACK_LIMIT:]
            circle.requests[request] = circle.rev
            while len(circle.requests) > CIRCLE_REQUEST_MEMORY:
                circle.requests.pop(next(iter(circle.requests)))
        circle.round = round_state
        self._circle_publish(topic, room)

    def _circle_close(self, topic: str, room: _Room, request: str | None = None) -> None:
        # A closed round keeps only the fields the browser protocol allows
        # without an id, so it also survives the presence schema check.
        room.circle.last_motion_src_at = -math.inf
        self._circle_commit(
            topic, room, {"id": None, "rev": room.circle.rev, "by": "server", "acks": list(room.circle.round.get("acks") or []) if room.circle.round else []}, request
        )

    def _circle_next_owner(self, room: _Room, members: list[str]) -> str:
        # Peer order is join order, the same order the client uses for seats
        # and for circle ownership handoff.
        for pid in room.peers:
            if pid in members:
                return pid
        return members[0] if members else ""

    def _circle_replace_members(
        self, topic: str, room: _Room, round_state: dict, members: list[str], walking: list[str], request: str | None,
    ) -> None:
        if not members:
            self._circle_close(topic, room, request)
            return
        updated = {**round_state, "members": members, "walking": walking}
        sway = round_state.get("sway")
        if sway is not None:
            updated["sway"] = (
                {**sway, **{key: [m for m in sway[key] if m in members] for key in ("yes", "arrivals")}}
                if sway["owner"] in members else None
            )
        if round_state.get("owner") not in members:
            owner = self._circle_next_owner(room, members)
            room.circle.last_motion_src_at = -math.inf
            updated.update({
                "owner": owner,
                "walking": [member for member in walking if member != owner],
                "runOwner": owner,
                "run": None,
                "baseline": 0,
            })
        self._circle_commit(topic, room, updated, request)

    def _circle_drop(self, topic: str, room: _Room, pid: str) -> None:
        round_state = room.circle.round
        if not round_state or round_state.get("id") is None or pid not in (round_state.get("members") or []):
            return
        members = [member for member in round_state["members"] if member != pid]
        walking = [member for member in (round_state.get("walking") or []) if member != pid]
        self._circle_replace_members(topic, room, round_state, members, walking, None)

    def _circle_observe_motion(self, topic: str, room: _Room, pid: str, motion: dict, src_at: float) -> None:
        round_state = room.circle.round
        if not round_state or round_state.get("owner") != pid:
            return
        if motion.get("circleId") != round_state.get("id") or not _motion(motion):
            return
        if src_at <= room.circle.last_motion_src_at:
            return
        room.circle.last_motion_src_at = src_at
        run = {key: motion[key] for key in ("at", "start", "bpm", "id", "next", "circleId") if key in motion}
        round_state["run"] = run
        round_state["runOwner"] = pid
        round_state["baseline"] = motion["at"]

    def _circle_intent(self, topic: str, room: _Room, peer: _Peer, pid: str, act: dict) -> None:
        request = act.get("request")
        op = act.get("op")
        if not _identifier(request) or not isinstance(op, str) or op not in CIRCLE_OPS:
            self._circle_deny(topic, room, peer, "invalid_intent", request)
            return
        if request in room.circle.requests:
            # Same intent retried after a lost frame: answer without committing.
            self._circle_publish(topic, room, only=peer)
            return
        round_state = room.circle.round
        if op == "open":
            if round_state is not None and round_state.get("id"):
                if round_state.get("owner") == pid:
                    self._circle_publish(topic, room, only=peer)
                else:
                    self._circle_deny(topic, room, peer, "circle_exists", request)
                return
            name = act.get("name")
            clean_name = name.strip()[:24] if isinstance(name, str) else ""
            room.circle.last_motion_src_at = -math.inf
            self._circle_commit(topic, room, {
                "id": request,
                "owner": pid,
                "name": clean_name or pid[:24],
                "members": [pid],
                "walking": [],
                "count": 0,
                "spawns": [],
                "arrivals": [],
                "run": None,
                "runOwner": pid,
                "baseline": 0,
                "acks": [],
            }, request)
            return
        if round_state is None or round_state.get("id") is None or round_state.get("id") != act.get("id"):
            self._circle_deny(topic, room, peer, "stale_circle", request)
            return
        members = list(round_state.get("members") or [])
        if op.startswith("sway"):
            if pid not in members or pid in (round_state.get("walking") or []):
                self._circle_deny(topic, room, peer, "not_member", request)
                return
            sway = round_state.get("sway")
            now = now_ms()
            if sway and sway["until"] <= now:
                sway = None
            if op in {"swayStart","swayTap"} and (not sway or sway["owner"] == pid):
                sway = _sway_tap(sway, pid, now)
            elif sway:
                if op == "swayStop" and sway["owner"] == pid:
                    sway = None
                elif op == "swayJoin" and pid not in sway["yes"]:
                    sway = {**sway, "yes": [*sway["yes"], pid]}
                elif op == "swayLeave" and sway["owner"] != pid:
                    sway = {**sway, "yes": [m for m in sway["yes"] if m != pid]}
            self._circle_commit(topic, room, {**round_state, "sway": sway}, request)
            return
        if op == "add":
            if round_state.get("owner") != pid:
                self._circle_deny(topic, room, peer, "not_owner", request)
                return
            if round_state.get("count", 0) >= CIRCLE_MAX:
                self._circle_deny(topic, room, peer, "circle_full", request)
                return
            arrival = act.get("arrival")
            if arrival is not None and not _arrival(arrival):
                self._circle_deny(topic, room, peer, "invalid_intent", request)
                return
            spawns = list(round_state.get("spawns") or [])
            at = max(now_ms() + 115, (spawns[-1] + 240) if spawns else 0)
            arrivals = list(round_state.get("arrivals") or [])
            if arrival is not None:
                duration = max(1, arrival["finish"] - arrival["at"])
                finish = at + duration
                if not _number(finish):
                    self._circle_deny(topic, room, peer, "invalid_intent", request)
                    return
                arrivals.append({
                    "at": at,
                    "angle": arrival["angle"],
                    "x": arrival["x"],
                    "z": arrival["z"],
                    "distance": arrival["distance"],
                    "finish": finish,
                })
            else:
                arrivals.append(None)
            self._circle_commit(topic, room, {
                **round_state, "count": round_state.get("count", 0) + 1,
                "spawns": [*spawns, at], "arrivals": arrivals,
            }, request)
            return
        if op == "join":
            if pid in members:
                self._circle_publish(topic, room, only=peer)
                return
            walking = list(round_state.get("walking") or [])
            if act.get("walk") is True and pid not in walking:
                walking.append(pid)
            sway = round_state.get("sway")
            if sway and sway["until"] > now_ms():
                sway = {**sway, "yes": [*sway["yes"], pid], "arrivals": [*sway["arrivals"], pid]}
            self._circle_commit(topic, room, {
                **round_state, "members": [*members, pid], "walking": walking, "sway": sway,
            }, request)
            return
        if op == "arrived":
            if pid not in members:
                self._circle_deny(topic, room, peer, "not_member", request)
                return
            walking = list(round_state.get("walking") or [])
            if pid not in walking:
                self._circle_publish(topic, room, only=peer)
                return
            self._circle_commit(topic, room, {**round_state, "walking": [member for member in walking if member != pid]}, request)
            return
        if op == "leave":
            if pid not in members:
                self._circle_publish(topic, room, only=peer)
                return
            walking = [member for member in (round_state.get("walking") or []) if member != pid]
            self._circle_replace_members(topic, room, round_state, [m for m in members if m != pid], walking, request)
            return
        if op == "dissolve":
            if round_state.get("owner") != pid:
                self._circle_deny(topic, room, peer, "not_owner", request)
                return
            self._circle_close(topic, room, request)

    def _dispatch(self, topic: str, pid: str, peer: _Peer, packet: dict) -> bool:
        ref = packet.get("ref")
        if packet.get("topic") == "phoenix" and packet.get("event") == "heartbeat":
            if isinstance(ref, str):
                peer.send(_reply("phoenix", ref))
            return True
        if packet.get("topic") != topic or self.voice.is_kicked(topic, pid):
            return True

        event = packet.get("event")
        if event == "phx_leave":
            return False

        payload = packet.get("payload")
        if not isinstance(payload, dict):
            return True
        if event == "moderate" and VOICE_CAPABILITY in peer.capabilities:
            reason = self.voice.moderate(topic, pid, payload)
            if isinstance(ref, str) and len(ref) <= 32:
                peer.send(_reply(topic, ref, reason))
            return True
        if event == "room_media" and MEDIA_CAPABILITY in peer.capabilities:
            reason = self._set_media(topic, pid, peer, payload)
            if isinstance(ref, str) and len(ref) <= 32:
                peer.send(_reply(topic, ref, reason))
            return True
        data = payload.get("payload")
        if not isinstance(data, dict):
            return True

        room = self._rooms[topic]
        if event == "presence" and payload.get("event") == "track":
            presence = {key: value for key, value in data.items() if key != "rv"}
            presence["pid"] = pid
            if pid not in room.seq:
                room.seq[pid] = room.next_seq
                room.next_seq += 1
            presence["seq"] = room.seq[pid]
            if _valid_presence(presence, peer.capabilities) and peer.presence != presence:
                first_track = peer.presence is None
                peer.presence = presence
                if first_track:
                    self.voice.player_joined(topic, pid)
                self._publish_presence(
                    topic, room, upsert=presence, snapshot_for=peer if first_track else None,
                )
                if first_track:
                    new_peer = None if self.voice.host_id(topic) == pid else peer
                    self._publish_media(topic, room, new_peer=new_peer)
                    self._circle_publish(topic, room, only=peer)
        elif event == "broadcast" and payload.get("event") == "act" and peer.presence is not None:
            action = data.get("k")
            if action == "cdeny":
                # Denials are server-only; never relay spoofed cdeny frames.
                return True
            if CIRCLE_AUTH_CAPABILITY in peer.capabilities and action == "cintent":
                self._circle_intent(topic, room, peer, pid, data)
                return True
            if action == "cstate" and (
                CIRCLE_AUTH_CAPABILITY in peer.capabilities
                or any(CIRCLE_AUTH_CAPABILITY in member.capabilities for member in room.peers.values())
            ):
                # Authoritative rooms trust the relay; ignore client snapshots
                # so a stale or forged round can never overwrite the room.
                return True
            if action == "wmotion":
                if not (peer.capabilities & CIRCLE_CAPABILITIES):
                    return True
                motion = data.get("motion")
                if not isinstance(motion, dict) or not _motion(motion):
                    return True
                # Rebase the leader's timestamps onto the relay clock first so
                # both relayed frames and late-join snapshots share one clock.
                src_at = motion["at"]
                snow = now_ms()
                delta = snow - src_at
                rebased_start = motion["start"] + delta
                if not _number(rebased_start):
                    return True
                rebased_motion = {**motion, "at": snow, "start": rebased_start}
                self._circle_observe_motion(topic, room, pid, rebased_motion, src_at)
                data = {**data, "snow": snow, "motion": rebased_motion}
            if isinstance(action, str) and 0 < len(action) <= 16 and _valid_action(data, peer.capabilities):
                if action == "vs":
                    reason = self._set_media(topic, pid, peer, {"kind": "video", "media": {
                        "type": "vod", "bv": data.get("bv"), "p": data.get("p", 1),
                        "sec": data.get("sec", 0), "dm": data.get("dm") in (True, 1),
                        "delay": data.get("cd", 3000),
                    }})
                    if reason is not None and isinstance(ref, str) and len(ref) <= 32:
                        peer.send(_reply(topic, ref, reason))
                    return True
                if action == "vcd" and self.voice.host_id(topic) != pid:
                    if isinstance(ref, str) and len(ref) <= 32:
                        peer.send(_reply(topic, ref, "host_only"))
                    return True
                if action == "msg" and self.voice.chat_muted(topic, pid):
                    if isinstance(ref, str) and len(ref) <= 32:
                        peer.send(_reply(topic, ref, "chat_muted"))
                    return True
                message = _Action.encode(topic, {**data, "f": pid})
                room.broadcast_action(peer, message)
        return True

    def _leave(self, topic: str, pid: str) -> None:
        room = self._rooms[topic]
        peer = room.peers.pop(pid)
        room.seq.pop(pid, None)
        was_host = self.voice.host_id(topic) == pid
        self.voice.player_left(topic, pid)
        self._circle_drop(topic, room, pid)
        if not room.peers:
            if room.action_flush is not None:
                room.action_flush.cancel()
            del self._rooms[topic]
        elif peer.presence is not None:
            self._publish_presence(topic, room, remove=pid)
            if was_host:
                self._publish_media(topic, room)

    async def handle(self, request: web.Request) -> web.WebSocketResponse:
        if not _same_origin(request):
            raise web.HTTPForbidden()
        active_connections = len(self._pending_sockets) + len(self._game_sockets) + len(self._voice_sockets)
        if active_connections >= 2 * MAX_CONNECTIONS or len(self._pending_sockets) >= MAX_CONNECTIONS:
            raise web.HTTPServiceUnavailable()

        socket = web.WebSocketResponse(
            heartbeat=20, receive_timeout=60, timeout=3, max_msg_size=MAX_FRAME_BYTES, compress=False
        )
        pool = self._pending_sockets
        pool.add(socket)
        try:
            await socket.prepare(request)
            hello = await asyncio.wait_for(socket.receive(), JOIN_TIMEOUT)
            if hello.type != WSMsgType.TEXT:
                return socket

            join = _decode(hello.data)
            if not join:
                return socket
            if join.get("event") == "voice_join":
                if len(self._voice_sockets) >= MAX_CONNECTIONS:
                    return socket
                pool.remove(socket)
                pool = self._voice_sockets
                pool.add(socket)
                await self.voice.handle(socket, join)
                return socket
            if join.get("event") != "phx_join":
                return socket
            topic = join.get("topic")
            ref = join.get("ref")
            payload = join.get("payload")
            config = payload.get("config") if isinstance(payload, dict) else None
            presence = config.get("presence") if isinstance(config, dict) else None
            pid = presence.get("key") if isinstance(presence, dict) else None
            if not isinstance(ref, str) or len(ref) > 32:
                return socket
            if (
                not isinstance(topic, str)
                or not topic.startswith(TOPIC_PREFIX)
                or not ROOM_CODE.fullmatch(topic[len(TOPIC_PREFIX):])
                or not isinstance(pid, str)
                or pid == "server"
                or not PLAYER_ID.fullmatch(pid)
            ):
                reply_topic = topic if isinstance(topic, str) and len(topic) <= 64 else ""
                await socket.send_frame(_reply(reply_topic, ref, "invalid_join"), WSMsgType.TEXT)
                return socket

            if len(self._game_sockets) >= MAX_CONNECTIONS:
                await socket.send_frame(_reply(topic, ref, "server_full"), WSMsgType.TEXT)
                return socket
            if self.voice.is_kicked(topic, pid):
                await socket.send_frame(_reply(topic, ref, "room_kicked"), WSMsgType.TEXT)
                return socket

            room = self._rooms.get(topic)
            if payload.get("join_existing") is True and (room is None or room.player_count == 0):
                await socket.send_frame(_reply(topic, ref, "room_closed"), WSMsgType.TEXT)
                return socket
            if room is None:
                room = self._rooms[topic] = _Room()
            if pid in room.peers:
                await socket.send_frame(_reply(topic, ref, "player_in_use"), WSMsgType.TEXT)
                return socket
            if len(room.peers) >= self._max_room_players:
                await socket.send_frame(_reply(topic, ref, "room_full"), WSMsgType.TEXT)
                return socket

            requested = payload.get("capabilities")
            capabilities = frozenset(
                value for value in requested if isinstance(value, str) and value in CAPABILITIES
            ) if isinstance(requested, list) else frozenset()
            batch_prefix = None
            if "action_batch" in capabilities:
                batch_prefix = _room_frame_prefix(topic, b"player_actions") + b',"payload":{"actions":['

            pool.remove(socket)
            pool = self._game_sockets
            pool.add(socket)
            peer = _Peer(socket, request.transport, capabilities=capabilities, batch_prefix=batch_prefix)
            room.peers[pid] = peer
            voice_ticket = self.voice.register(
                topic, pid,
                notify=lambda event, data: peer.send(_encode(topic, event, data)),
                close_game=lambda: socket.close(code=KICKED_CODE, message=b"kicked"),
                voice_enabled=VOICE_CAPABILITY in capabilities,
            )
            writer = asyncio.create_task(peer.write_messages())
            try:
                peer.send(_reply(
                    topic, ref, max_players=self._max_room_players,
                    capabilities=capabilities, voice_ticket=voice_ticket,
                ))
                loop = asyncio.get_running_loop()
                track_deadline = loop.time() + JOIN_TIMEOUT
                batch_reads = 0
                while not socket.closed:
                    if peer.presence is None:
                        message = await asyncio.wait_for(socket.receive(), track_deadline - loop.time())
                    else:
                        message = await socket.receive()
                    if message.type != WSMsgType.TEXT:
                        break
                    packet = _decode(message.data)
                    if packet is not None and not self._dispatch(topic, pid, peer, packet):
                        break
                    batch_reads += 1
                    if batch_reads == READ_BURST:
                        batch_reads = 0
                        await asyncio.sleep(0)
            finally:
                self._leave(topic, pid)
                writer.cancel()
                await asyncio.gather(writer, return_exceptions=True)
        except (OSError, TimeoutError):
            pass
        finally:
            pool.discard(socket)
            if socket.prepared and not socket.closed:
                await socket.close()
        return socket
