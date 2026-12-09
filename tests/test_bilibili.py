import json
import unittest
from unittest.mock import patch

from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

from server.app import create_app
from server.bilibili import room_ids_from_page


def event_page():
    event = {"layerTree": [{"slots": [{"children": [
        {"name": "EraImage", "props": {"roomId": "1234"}},
        {"name": "EraLiveNonRevenuePlayer", "props": {"roomsConfig": [
            {"roomId": "8301201", "tabText": None},
            {"roomId": "8301202", "tabText": "纯净流"},
        ]}},
    ]}]}]}
    return f"<script>window.__BILIACT_EVAPAGEDATA__ = {json.dumps(event)}\nwindow.other = {{}}</script>"


class BilibiliLivePageTests(unittest.TestCase):
    def test_event_page_returns_configured_live_rooms_in_order(self):
        self.assertEqual(room_ids_from_page(event_page()), ["8301201", "8301202"])

    def test_normal_room_resolves_short_url_to_room_id(self):
        room = {"roomInitRes": {"code": 0, "data": {"short_id": 1234, "room_id": 9196015}}}
        page = f"<script>window.__NEPTUNE_IS_MY_WAIFU__={json.dumps(room)}</script>"
        self.assertEqual(room_ids_from_page(page), ["9196015"])

    def test_unavailable_metadata_has_no_room_id(self):
        page = '<script>window.__NEPTUNE_IS_MY_WAIFU__={"roomInitRes":{"code":-404}}</script>'
        self.assertEqual(room_ids_from_page(page), [])


class BilibiliLiveResolverTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.activity_requests = []

        async def room_init(request):
            if request.query.get("id") != "521":
                raise web.HTTPNotFound()
            return web.json_response({"code": 0, "data": {"short_id": 521, "room_id": 9567001}})

        async def serve_event(request):
            public_id = request.match_info["id"]
            self.activity_requests.append(public_id)
            redirect = {"8301201": "/431", "8301202": "/64091", "64091": "/432"}.get(public_id)
            if redirect:
                raise web.HTTPFound(redirect)
            if public_id in {"431", "432", "433"}:
                return web.Response(text=event_page(), content_type="text/html")
            raise web.HTTPNotFound()

        provider = web.Application()
        provider.router.add_get("/room/v1/Room/room_init", room_init)
        provider.router.add_get("/{id}", serve_event)
        upstream = TestServer(provider)
        await upstream.start_server()
        self.addAsyncCleanup(upstream.close)
        origin = upstream.make_url("/").origin()
        self.enterContext(patch.multiple("server.bilibili", LIVE_ORIGIN=origin, LIVE_API_ORIGIN=origin))
        self.client = TestClient(TestServer(create_app()))
        self.addAsyncCleanup(self.client.close)
        await self.client.start_server()

    async def assert_resolved(self, public_id, room_id):
        async with self.client.get(f"/bilibili/live/{public_id}") as response:
            self.assertEqual(response.status, 200)
            self.assertEqual(await response.json(), {"room_id": room_id})

    async def test_distinguishes_aliases_that_return_identical_activity_pages(self):
        await self.assert_resolved("431", "8301201")
        await self.assert_resolved("432", "8301202")

    async def test_resolves_uncatalogued_short_room_with_room_init_api(self):
        await self.assert_resolved("521", "9567001")
        self.assertEqual(self.activity_requests, [])

    async def test_preserves_explicit_canonical_feed(self):
        await self.assert_resolved("8301202", "8301202")

    async def test_uses_first_feed_when_no_candidate_redirects_to_activity_page(self):
        await self.assert_resolved("433", "8301201")
