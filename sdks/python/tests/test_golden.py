"""Replays the golden contract files through the SDK.

The golden files (``server/test/fixtures/contract``) record what the server answers to /api/v1 requests. The
server's own test replays them against the real app. Here they are replayed the other way round: a replay server
answers every request with the recorded response, and the SDK makes the requests. So the test fails when

- the SDK sends a request that differs from the recorded one (path, listed headers, body), or
- the SDK cannot read, or misreads, a recorded answer (a segment, a 304, an error body, the definitions).

Most steps go through the SDK as they are. A step that the SDK would never send as it stands (a weak ETag, an
If-Match without quotes, a text/plain body, a bad token, a body with a key the contract does not know) goes through the
SDK too, but a wrapper around the transport swaps in the recorded header or body, so the SDK still reads the answer.
A step that has no SDK method at all is sent as plain HTTP and counted in RAW_STEPS. This is the Node SDK's
``golden.test.ts``, step for step.
"""

import functools
import json
import os
import re
import unittest
from typing import Any, Dict, List, NamedTuple, Optional
from urllib.parse import unquote

from helpers import SDK_ROOT, CollectLogger, WorldCase

import prefbase
from prefbase._http import Response, urllib_transport
from prefbase._warn import reset_warnings
from replay import REPLAY_TOKENS, Replay, canonical, fill, header_of

CONTRACT_DIR = os.path.join(SDK_ROOT, "..", "..", "server", "test", "fixtures", "contract")
NAMES = sorted(f for f in os.listdir(CONTRACT_DIR) if re.match(r"^\d+-.+\.json$", f))

#: The steps that no SDK method makes. Anything else that is added to a file must go through the SDK.
RAW_STEPS = [
    "09-path-errors step 11",  # GET /api/v1/projects/demo/nothing: a path that is no route
    "11-definitions step 2",  # the SDK does not send If-None-Match for the definitions, so it never gets their 304
    "11-definitions step 3",
]


class Route(NamedTuple):
    kind: str
    project: str
    user: Optional[str]
    segment: str
    key: str


def parse_route(path: str) -> Optional[Route]:
    """Reads the path of a step into the call it stands for, or None when no SDK method makes that request."""
    user = re.match(r"^/api/v1/projects/([^/]+)/users/([^/]+)/segments/([^/]+)(?:/explain/([^/]+))?$", path)
    if user:
        project, name, segment, key = (unquote(part) if part is not None else "" for part in user.groups())
        return Route("explain" if user.group(4) is not None else "segment", project, name, segment, key)
    project_scope = re.match(r"^/api/v1/projects/([^/]+)/segments/([^/]+)(?:/explain/([^/]+))?$", path)
    if project_scope:
        project, segment, key = (unquote(part) if part is not None else "" for part in project_scope.groups())
        return Route("explain" if project_scope.group(3) is not None else "segment", project, None, segment, key)
    definitions = re.match(r"^/api/v1/projects/([^/]+)/definitions$", path)
    return Route("definitions", unquote(definitions.group(1)), None, "", "") if definitions else None


class Run(NamedTuple):
    problems: List[str]
    served: int
    raw: List[str]
    lines: List[str]
    #: How many preferences with options the replay compared with options(key).
    options_checked: int


class Driver:
    def __init__(self, file: Dict[str, Any], definitions_ttl: float = 60.0) -> None:
        self.file = file
        self.replay = Replay(file)
        self.logger = CollectLogger()
        self.raw: List[str] = []
        self.problems: List[str] = []
        #: The TTL of the clients of the definitions steps. It keeps the answer fresh, so options(key) sends no request.
        self.definitions_ttl = definitions_ttl
        # What the next request of the SDK gets in place of its own header or body.
        self.override_headers: Dict[str, Optional[str]] = {}
        self.override_body: Optional[bytes] = None
        self.definitions_clients: Dict[str, "prefbase.Prefbase"] = {}
        self.options_checked = 0
        self.clients: Dict[str, "prefbase.Prefbase"] = {}
        #: The ETag the SDK holds for a slot, from the recorded answers.
        self.etags: Dict[str, str] = {}
        #: The last 200 body of a slot.
        self.bodies: Dict[str, Any] = {}

    def run(self) -> Run:
        try:
            for i, step in enumerate(self.file["steps"]):
                label = f"{self.file['name']} step {i + 1}"
                try:
                    self.run_step(label, step)
                except Exception as error:  # noqa: BLE001 - an SDK that raises where it should not is a problem to report
                    self.problems.append(f"{label}: unexpected {error!r}")
        finally:
            self.replay.close()
        return Run(self.replay.problems + self.problems, self.replay.served(), self.raw, self.logger.lines, self.options_checked)

    def transport(self, method: str, url: str, headers: Any, body: Optional[bytes], timeout: float) -> Response:
        sent = dict(headers)
        for name, value in self.override_headers.items():
            for existing in [k for k in sent if k.lower() == name.lower()]:
                del sent[existing]
            if value is not None:
                sent[name] = value
        if self.override_body is not None:
            body = self.override_body
        return urllib_transport(method, url, sent, body, timeout)

    def client_for(self, project: str, token: str) -> Any:
        key = f"{project}|{token}"
        if key not in self.clients:
            # ttl 0: every get_all() asks the replay server, as every step of a file is a request.
            self.clients[key] = prefbase.Prefbase(
                url=self.replay.url, token=token, project=project, ttl=0, logger=self.logger, transport=self.transport
            )
        return key, self.clients[key]

    def definitions_client_for(self, project: str, token: str) -> Any:
        """A client for the definitions steps. definitions() always asks the server. Its TTL keeps the answer fresh, so
        options(key) answers from it with no request: a request would be a step too many for the replay server."""
        key = f"{project}|{token}"
        if key not in self.definitions_clients:
            self.definitions_clients[key] = prefbase.Prefbase(
                url=self.replay.url, token=token, project=project, ttl=self.definitions_ttl, logger=self.logger, transport=self.transport
            )
        return self.definitions_clients[key]

    def check_options(self, label: str, client: Any, answer: Optional[Dict[str, Any]]) -> None:
        """options(key) for every preference of a definitions answer: the recorded options, or None. It sends no request."""
        for segment in (answer or {}).get("segments", []):
            for pref in segment["preferences"]:
                recorded = pref.get("options")
                want = None
                if recorded is not None:
                    self.options_checked += 1
                    want = {
                        "items": [{"value": item["value"], **({"label": item["label"]} if "label" in item else {})} for item in recorded["items"]],
                        "source": recorded["source"],
                        "fetched_at": recorded["fetchedAt"],
                        "fallback": recorded["fetchedAt"] is None,
                        "stale": recorded["stale"],
                    }
                got = self.attempt(lambda: client.segment(segment["key"]).options(pref["key"]))
                if got is not None and not isinstance(got, Exception):
                    got = {
                        "items": [{"value": item.value, **({"label": item.label} if item.label is not None else {})} for item in got.items],
                        "source": got.source,
                        "fetched_at": got.fetched_at,
                        "fallback": got.fallback,
                        "stale": got.stale,
                    }
                self.check(f"{label} options of {pref['key']}", got, want)

    def check(self, label: str, got: Any, want: Any) -> None:
        if isinstance(got, Exception):
            self.problems.append(f"{label}: raised {got!r}, the file says {canonical(want)}")
        elif canonical(got) != canonical(want):
            self.problems.append(f"{label}: got {canonical(got)}, the file says {canonical(want)}")

    def expect_state(self, label: str, state: Any, body: Optional[Dict[str, Any]]) -> None:
        body = body or {}
        self.check(
            label,
            {"values": state.values, "sources": state.sources, "meta": state.meta, "revision": state.revision},
            {"values": body.get("values"), "sources": body.get("sources"), "meta": body.get("meta"), "revision": body.get("revision")},
        )
        self.check(f"{label} stale", state.stale, False)

    def expect_refusal(self, label: str, error: Any, status: int, body: Optional[Dict[str, Any]]) -> None:
        """The error is a ``PrefbaseError`` with the fields of the recorded error body."""
        body = body or {}
        if not isinstance(error, prefbase.PrefbaseError):
            self.problems.append(f"{label}: expected a PrefbaseError, got {error!r}")
            return
        self.check(
            label,
            {"status": error.status, "code": error.code, "message": str(error), "hint": error.hint, "key": error.key, "expected": error.expected},
            {"status": status, "code": body.get("code"), "message": body.get("error"), "hint": body.get("hint", ""), "key": body.get("key"), "expected": body.get("expected")},
        )

    def run_step(self, label: str, step: Dict[str, Any]) -> None:
        request, response = step["request"], step["response"]
        variables = self.replay.vars
        path = fill(request["path"], variables)
        route = parse_route(path)
        has_conditional = header_of(request["headers"], "if-none-match") is not None
        if route is None or (route.kind == "definitions" and (has_conditional or response["status"] == 304)):
            self.raw.append(label)
            body = json.dumps(request["body"]).encode("utf-8") if "body" in request else None
            sent = urllib_transport(
                request["method"], self.replay.url + path, {k: fill(v, variables) for k, v in request["headers"].items()}, body, 5.0
            )
            self.check(label, sent.status, response["status"])
            return

        # Headers and body the SDK does not make by itself.
        headers: Dict[str, Optional[str]] = {}
        token = fill("{{TOKEN}}", variables)
        auth = header_of(request["headers"], "authorization")
        if auth is None:
            headers["Authorization"] = None
        else:
            value = fill(auth, variables)
            bearer = re.match(r"^Bearer (\S+)$", value)
            if bearer:
                token = bearer.group(1)
            else:
                headers["Authorization"] = value
        for name, value in request["headers"].items():
            if name.lower() not in ("authorization", "if-none-match", "if-match", "content-type"):
                headers[name] = fill(value, variables)

        client_key, client = self.client_for(route.project, token)
        slot = f"{client_key}|{path}"
        recorded_etag = header_of(response.get("headers"), "etag")
        answer = response.get("body")

        if route.kind == "definitions":
            self.set_override(headers)
            definitions_client = self.definitions_client_for(route.project, token)
            outcome = self.attempt(definitions_client.definitions)
            if response["status"] == 200:
                self.check(label, outcome, answer)
                self.check_options(label, definitions_client, answer)
            else:
                self.expect_refusal(label, outcome, response["status"], answer)
            return

        segment = client.segment(route.segment) if route.user is None else client.user(route.user).segment(route.segment)

        if route.kind == "explain":
            self.set_override(headers)
            outcome = self.attempt(lambda: segment.explain(route.key))
            if response["status"] == 200:
                self.check(label, outcome, answer)
            else:
                self.expect_refusal(label, outcome, response["status"], answer)
            return

        if request["method"] == "GET":
            conditional = header_of(request["headers"], "if-none-match")
            if conditional is None:
                # The SDK would send the ETag it holds. The file's request has none, so the SDK starts again.
                client.invalidate()
                for key in [k for k in self.etags if k.startswith(f"{client_key}|")]:
                    del self.etags[key]
            else:
                wanted = fill(conditional, variables)
                if self.etags.get(slot) != wanted:
                    headers["If-None-Match"] = wanted
            self.set_override(headers)
            if response["status"] == 200:
                self.expect_state(label, segment.get_all(), answer)
                if recorded_etag is None:
                    self.etags.pop(slot, None)
                else:
                    self.etags[slot] = recorded_etag
                self.bodies[slot] = answer or {}
            elif response["status"] == 304:
                self.expect_state(label, segment.get_all(), self.bodies.get(slot))
            else:
                # A read does not raise a refusal: it falls back, and with nothing to fall back on it is unavailable.
                outcome = self.attempt(segment.get_all)
                if isinstance(outcome, Exception):
                    if not isinstance(outcome, prefbase.PrefbaseUnavailableError):
                        self.problems.append(f"{label}: expected PrefbaseUnavailableError, got {outcome!r}")
                    else:
                        wanted_reason = f"{response['status']} {(answer or {}).get('code')}"
                        if wanted_reason not in outcome.reason:
                            self.problems.append(f"{label}: reason {outcome.reason!r} lacks {wanted_reason!r}")
                else:
                    self.check(f"{label} stale", outcome.stale, True)
            return

        # PATCH
        content_type = header_of(request["headers"], "content-type")
        if content_type is not None and content_type != "application/json":
            headers["Content-Type"] = content_type
        if_match = header_of(request["headers"], "if-match")
        if_revision: Optional[int] = None
        if if_match is not None:
            quoted = re.fullmatch(r'"(\d+)"', fill(if_match, variables))
            if quoted is None:
                headers["If-Match"] = fill(if_match, variables)
            else:
                if_revision = int(quoted.group(1))
        sent_body = request.get("body")
        known = isinstance(sent_body, dict) and all(k in ("set", "unset") for k in sent_body)
        body_override = None if known or sent_body is None else json.dumps(sent_body).encode("utf-8")
        self.set_override(headers, body_override)
        change = sent_body if known else {"set": {}}
        written = self.attempt(lambda: segment.update(set=change.get("set"), unset=change.get("unset"), if_revision=if_revision))
        if response["status"] == 200:
            if isinstance(written, Exception):
                self.problems.append(f"{label}: the write raised {written!r}")
                return
            self.expect_state(label, written, answer)
            if recorded_etag is None:
                self.etags.pop(slot, None)
            else:
                self.etags[slot] = recorded_etag
            self.bodies[slot] = answer or {}
        else:
            self.expect_refusal(label, written, response["status"], answer)

    def set_override(self, headers: Dict[str, Optional[str]], body: Optional[bytes] = None) -> None:
        self.override_headers = headers
        self.override_body = body

    @staticmethod
    def attempt(call: Any) -> Any:
        """The result of a call, or the exception it raised."""
        try:
            return call()
        except Exception as error:  # noqa: BLE001
            return error


@functools.lru_cache(maxsize=None)
def replay_file(name: str) -> Run:
    reset_warnings()
    with open(os.path.join(CONTRACT_DIR, name), "r", encoding="utf-8") as handle:
        file = json.load(handle)
    try:
        return Driver(file).run()
    finally:
        reset_warnings()


class GoldenFilesTest(unittest.TestCase):
    maxDiff = None

    def test_finds_the_files(self) -> None:
        self.assertGreaterEqual(len(NAMES), 16)

    def test_replays_every_file_through_the_sdk(self) -> None:
        for name in NAMES:
            with self.subTest(name):
                with open(os.path.join(CONTRACT_DIR, name), "r", encoding="utf-8") as handle:
                    steps = json.load(handle)["steps"]
                run = replay_file(name)
                self.assertEqual(run.problems, [], "what the replay did not like")
                self.assertEqual(run.served, len(steps), "every step was requested once")
                # No log line holds a token.
                for token in REPLAY_TOKENS.values():
                    self.assertNotIn(token, "\n".join(run.lines))

    def test_compares_options_with_the_recorded_options_of_the_function_files(self) -> None:
        # Files 18 to 20 hold the options of a preference with functions: the fallback, a result, a failed run, a
        # stored value that is no longer offered. File 22 holds map keys and whole objects. Without this count, a loop
        # that compares nothing would pass.
        checked = {name: replay_file(name).options_checked for name in NAMES}
        self.assertGreaterEqual(checked["18-options-function.json"], 3)
        self.assertGreaterEqual(checked["19-options-function-error.json"], 3)
        self.assertGreaterEqual(checked["20-not-offered.json"], 1)
        self.assertGreaterEqual(checked["22-functions-all-types.json"], 4)

    def test_fails_when_options_sends_a_request(self) -> None:
        # The mutation check: a client whose TTL keeps nothing fresh sends a request for each options(key) call. The
        # replay must say so. (Steps 1 to 3 of file 18 are the same request, so look at the count, not at a message.)
        reset_warnings()
        try:
            with open(os.path.join(CONTRACT_DIR, "18-options-function.json"), "r", encoding="utf-8") as handle:
                file = json.load(handle)
            run = Driver(file, definitions_ttl=0).run()
        finally:
            reset_warnings()
        self.assertGreater(run.served, len(file["steps"]))
        self.assertNotEqual(run.problems, [])

    def test_sends_every_step_through_the_sdk_except_the_ones_that_have_no_sdk_method(self) -> None:
        raw: List[str] = []
        for name in NAMES:
            raw.extend(replay_file(name).raw)
        self.assertEqual(sorted(raw), RAW_STEPS)

    def test_warns_once_per_deprecated_preference_when_it_reads_the_recorded_answers_of_file_13(self) -> None:
        self.assertEqual(
            replay_file("13-deprecated.json").lines,
            [
                "prefbase: prefs.legacy_mode is deprecated (sunset 2026-01-01, use prefs/theme)",
                "prefbase: site.maintenance is deprecated",
            ],
        )


class ReplayServerTest(WorldCase):
    FILE: Dict[str, Any] = {
        "name": "synthetic",
        "steps": [
            {
                "request": {"method": "GET", "path": "/api/v1/projects/demo/definitions", "headers": {"Authorization": "Bearer {{TOKEN}}", "If-None-Match": '"x"'}},
                "response": {"status": 200, "headers": {"ETag": '"y"', "X-Absent": None}, "body": {"ok": True}},
                "capture": {"tag": "headers.etag", "flag": "body.ok"},
            },
            {"request": {"method": "PATCH", "path": "/a/{{flag}}", "headers": {}, "body": {"set": {"a": 1}}}, "response": {"status": 204}},
        ],
    }

    def fetch(self, url: str, method: str = "GET", headers: Optional[Dict[str, str]] = None, body: Optional[bytes] = None) -> Response:
        return urllib_transport(method, url, headers or {}, body, 5.0)

    def test_reports_a_request_that_differs_from_its_step_and_still_sends_the_recorded_answer(self) -> None:
        replay = Replay(self.FILE)
        try:
            first = self.fetch(f"{replay.url}/api/v1/projects/other/definitions", headers={"Authorization": "Bearer nope"})
            self.assertEqual(first.status, 200)
            self.assertEqual(first.headers.get("etag"), '"y"')
            self.assertNotIn("x-absent", first.headers)
            self.assertEqual(json.loads(first.body), {"ok": True})
            self.assertEqual({k: replay.vars[k] for k in ("tag", "flag")}, {"tag": '"y"', "flag": "true"})

            second = self.fetch(f"{replay.url}/a/true", "PATCH", {"Content-Type": "application/json"}, b'{"set":{"a":2}}')
            self.assertEqual(second.status, 204)
            third = self.fetch(f"{replay.url}/one-too-many")
            self.assertEqual(third.status, 599)
        finally:
            replay.close()
        self.assertEqual(len(replay.problems), 5)
        text = "\n".join(replay.problems)
        for part in ("path /api/v1/projects/other/definitions", "header Authorization", "header If-None-Match", "body", "no such step"):
            self.assertIn(part, text)

    def test_accepts_a_request_that_is_the_step(self) -> None:
        replay = Replay(self.FILE)
        try:
            self.fetch(
                f"{replay.url}/api/v1/projects/demo/definitions",
                headers={"Authorization": f"Bearer {REPLAY_TOKENS['TOKEN']}", "If-None-Match": '"x"'},
            )
            self.fetch(f"{replay.url}/a/true", "PATCH", {"Content-Type": "application/json"}, b'{"set":{"a":1}}')
        finally:
            replay.close()
        self.assertEqual(replay.problems, [])
        self.assertEqual(replay.served(), 2)

    def test_tells_a_one_from_true(self) -> None:
        replay = Replay(self.FILE)
        try:
            self.fetch(f"{replay.url}/api/v1/projects/demo/definitions", headers={"Authorization": f"Bearer {REPLAY_TOKENS['TOKEN']}", "If-None-Match": '"x"'})
            self.fetch(f"{replay.url}/a/true", "PATCH", {"Content-Type": "application/json"}, b'{"set":{"a":true}}')
        finally:
            replay.close()
        self.assertEqual(len(replay.problems), 1)


if __name__ == "__main__":
    unittest.main()
