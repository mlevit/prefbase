import copy
import pickle
import traceback
import unittest
from typing import Any, List, Mapping, Optional, Set

from helpers import CollectLogger, WorldCase, shipped_from

import prefbase
from fake_server import Hang, Status
from prefbase._http import Secret


def everything(value: Any, seen: Optional[Set[int]] = None, depth: int = 0) -> str:
    """Everything a caller or a log could show about a value: repr, str, attributes, slots, items, and for an
    exception its arguments, its traceback text and its whole chain."""
    seen = set() if seen is None else seen
    if id(value) in seen or depth > 12:
        return ""
    seen.add(id(value))
    parts: List[str] = [repr(value), str(value)]
    if isinstance(value, BaseException):
        parts.append("".join(traceback.format_exception(type(value), value, value.__traceback__)))
        parts.append(repr(value.args))
        parts.extend(everything(link, seen, depth + 1) for link in (value.__cause__, value.__context__) if link is not None)
    attributes = getattr(value, "__dict__", None)
    if isinstance(attributes, dict):
        parts.extend(everything(item, seen, depth + 1) for pair in attributes.items() for item in pair)
    # A slot is not in vars(), so only code that digs for it finds it. Secret holds the token in a slot on purpose.
    for cls in type(value).__mro__ if not isinstance(value, Secret) else ():
        for name in getattr(cls, "__slots__", ()):
            if hasattr(value, name):
                parts.append(everything(getattr(value, name), seen, depth + 1))
    if isinstance(value, Mapping):
        parts.extend(everything(item, seen, depth + 1) for pair in value.items() for item in pair)
    elif isinstance(value, (list, tuple, set, frozenset)):
        parts.extend(everything(item, seen, depth + 1) for item in value)
    return "\n".join(parts)


class TokenTest(WorldCase):
    def test_is_sent_in_the_authorization_header_and_nowhere_else(self) -> None:
        server = self.server()
        segment = self.client(server).user("u1").segment("settings")
        segment.get_all()
        segment.set({"font_size": 20})
        segment.explain("font_size")
        self.client(server).definitions()

        self.assertGreater(len(server.requests), 3)
        for request in server.requests:
            self.assertEqual(request["headers"]["authorization"], f"Bearer {server.token}")
            self.assertNotIn(server.token, request["path"])
            self.assertNotIn(server.token, request["body"])
            for name, value in request["headers"].items():
                if name != "authorization":
                    self.assertNotIn(server.token, str(value), name)

    def test_is_in_no_error_and_no_log_line_whatever_fails(self) -> None:
        server = self.server()
        logger = CollectLogger()
        token = server.token
        definition = shipped_from(server)
        seen: List[Any] = []

        def attempt(call: Any) -> Any:
            try:
                return call()
            except Exception as error:  # noqa: BLE001
                return error

        # A server that repeats the token in its error body.
        echo = self.client(server, logger=logger, definition=definition, token="pbp_wrong")
        server.script(
            Status(401, {"error": "bad token pbp_wrong", "code": "unauthorized pbp_wrong", "hint": "pbp_wrong is not valid"}),
            Status(403, {"error": "bad token pbp_wrong", "code": "forbidden pbp_wrong", "hint": "pbp_wrong", "key": "pbp_wrong", "expected": "pbp_wrong"}),
        )
        seen.append(echo.user("u1").segment("settings").get_all())
        seen.append(attempt(lambda: echo.user("u2").segment("settings").set({"font_size": 20})))
        self.assertNotIn("pbp_wrong", everything(seen))
        self.assertNotIn("pbp_wrong", "\n".join(logger.lines))

        # A custom transport that puts the whole header into its error, and into the error's cause.
        def leaky(method: str, url: str, headers: Mapping[str, str], body: Optional[bytes], timeout: float) -> Any:
            raise OSError(f"request failed: {dict(headers)}") from OSError(f"socket closed, sent {dict(headers)}")

        leaking = self.client(server, logger=logger, definition=definition, transport=leaky, ttl=0)
        seen.append(leaking.user("u1").segment("settings").get_all())
        seen.append(attempt(lambda: leaking.user("u1").segment("settings").set({"font_size": 20})))
        seen.append(attempt(leaking.definitions))
        seen.append(attempt(lambda: leaking.user("u1").segment("settings").explain("theme")))
        seen.append(attempt(lambda: self.client(server, logger=logger, transport=leaky).user("u9").segment("settings").get_all()))

        # Down, timing out, 5xx, 4xx, and a body that is not a segment.
        real = self.client(server, logger=logger, timeout=0.08, ttl=0)
        server.script(Hang(), Hang())
        seen.append(attempt(lambda: real.user("u3").segment("settings").get_all()))
        server.always(Status(503, {"error": "unavailable", "code": "unavailable"}))
        seen.append(attempt(lambda: real.user("u3").segment("settings").set({"font_size": 20})))
        server.always(Status(200, {"nonsense": True}))
        seen.append(attempt(lambda: real.user("u3").segment("settings").get_all()))
        server.always(None)
        seen.append(attempt(lambda: real.user("u3").segment("settings").set({"font_size": 2.5})))
        server.stop()
        seen.append(attempt(lambda: real.user("u3").segment("settings").set({"font_size": 20})))
        seen.append(attempt(lambda: real.user("u4").segment("settings").get_all()))

        self.assertGreater(len(logger.lines), 2)
        self.assertNotIn(token, everything(seen))
        self.assertNotIn(token, "\n".join(logger.lines))
        # The scrubbed text is what stays.
        self.assertIn("[token]", everything(seen))

    def test_an_error_does_not_keep_the_failed_request_in_its_chain(self) -> None:
        # A chained exception keeps its traceback, and the traceback keeps frames that held the request headers.
        def leaky(method: str, url: str, headers: Mapping[str, str], body: Optional[bytes], timeout: float) -> Any:
            raise OSError(f"failed: {dict(headers)}")

        client = prefbase.Prefbase(url="http://127.0.0.1:1", token="pbp_secret_value", project="demo", transport=leaky, logger=CollectLogger())
        with self.assertRaises(prefbase.PrefbaseUnavailableError) as read:
            client.user("u1").segment("s").get_all()
        with self.assertRaises(prefbase.PrefbaseUnavailableError) as write:
            client.user("u1").segment("s").set({"a": 1})
        for error in (read.exception, write.exception):
            self.assertIsNone(error.__cause__)
            self.assertIsNone(error.__context__)
            self.assertNotIn("pbp_secret_value", everything(error))

    def test_is_not_in_the_client_object_its_handles_or_what_they_return(self) -> None:
        server = self.server()
        cache_dir = self.dir()
        client = self.client(server, cache_dir=cache_dir)
        segment = client.user("u1").segment("settings")
        state = segment.set({"font_size": 20})
        text = everything([client, client.user("u1"), segment, state])
        self.assertNotIn(server.token, text)
        self.assertEqual(repr(client), "Prefbase(project='demo')")

    def test_cannot_be_pickled_or_deep_copied_by_accident(self) -> None:
        server = self.server()
        client = self.client(server)
        for dump in (pickle.dumps, copy.deepcopy):
            with self.subTest(dump=dump.__name__):
                with self.assertRaises((TypeError, pickle.PicklingError)):
                    dump(client)
        for dump in (pickle.dumps, copy.deepcopy, copy.copy):
            with self.subTest(dump=dump.__name__, what="the token itself"):
                with self.assertRaises((TypeError, pickle.PicklingError)):
                    dump(Secret(server.token))


if __name__ == "__main__":
    unittest.main()
