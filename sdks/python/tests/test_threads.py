import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Callable, List

from helpers import WorldCase

from prefbase._disk import CopyKey, read_copy


def run_in_threads(count: int, target: Callable[[int], Any]) -> List[Any]:
    """Runs ``target(i)`` in ``count`` threads that start together. An exception in a thread is raised here."""
    barrier = threading.Barrier(count)

    def run(i: int) -> Any:
        barrier.wait(10)
        return target(i)

    with ThreadPoolExecutor(max_workers=count) as pool:
        return list(pool.map(run, range(count)))


class ThreadSafetyTest(WorldCase):
    def test_parallel_gets_of_many_users_ask_the_server_once_for_each_segment(self) -> None:
        server = self.server()
        client = self.client(server, ttl=60)
        users = [f"user-{n}" for n in range(10)]
        for n, user in enumerate(users):
            server.set_stored("settings", user, "font_size", 10 + n)

        def read(_: int) -> List[int]:
            return [client.user(user).segment("settings").get_all().values["font_size"] for _ in range(3) for user in users]

        results = run_in_threads(12, read)
        self.assertTrue(all(result == [10 + n for _ in range(3) for n in range(10)] for result in results))
        # Callers that ask at the same time share one request, and later callers find the entry fresh.
        self.assertEqual(len(server.requests), 10)

    def test_parallel_gets_that_always_ask_the_server_get_correct_answers(self) -> None:
        server = self.server()
        segment = self.client(server, ttl=0).user("u1").segment("settings")
        server.set_stored("settings", "u1", "theme", "dark")

        def read(_: int) -> List[str]:
            return [segment.get_all().values["theme"] for _ in range(10)]

        self.assertEqual(run_in_threads(8, read), [["dark"] * 10] * 8)

    def test_parallel_writes_end_with_the_newest_state_in_memory_and_on_disk(self) -> None:
        server = self.server()
        cache_dir = self.dir()
        client = self.client(server, cache_dir=cache_dir, ttl=60)
        segment = client.user("u1").segment("settings")

        def write(i: int) -> None:
            for n in range(10):
                segment.set({"font_size": 8 + (i + n) % 30})

        run_in_threads(4, write)
        requests_before = len(server.requests)

        # 40 writes made revision 40. Writes that finish out of order must not leave an older revision in memory.
        state = segment.get_all()
        self.assertEqual(len(server.requests), requests_before)  # from memory
        self.assertEqual(state.revision, 40)
        saved = read_copy(cache_dir, CopyKey("demo", "u1", "settings"))
        assert saved is not None
        self.assertEqual((saved.revision, saved.values["font_size"]), (40, state.values["font_size"]))
        client.invalidate()
        self.assertEqual(segment.get_all().revision, 40)

    def test_reads_writes_and_refreshes_at_the_same_time_raise_nothing(self) -> None:
        server = self.server()
        cache_dir = self.dir()
        client = self.client(server, cache_dir=cache_dir, ttl=0.01)
        segment = client.user("u1").segment("settings")

        def work(i: int) -> None:
            for n in range(15):
                if i % 3 == 0:
                    segment.set({"font_size": 8 + n})
                elif i % 3 == 1:
                    self.assertIsInstance(segment.get_all().values["font_size"], int)
                else:
                    segment.refresh()
                    segment.get("theme")

        run_in_threads(9, work)
        client.invalidate()
        final = segment.get_all()
        self.assertFalse(final.stale)
        self.assertEqual(final.revision, 45)  # 3 writers x 15 writes

    def test_a_logger_that_calls_the_client_cannot_deadlock_a_read(self) -> None:
        server = self.server()
        holder: List[Any] = []

        class Reentrant:
            def warning(self, message: str) -> None:
                holder[0].user("u1").segment("settings").get_all()

        client = self.client(server, logger=Reentrant(), ttl=60)
        holder.append(client)
        server.set_stored("settings", "u1", "theme", "dark")
        server.segments[0]["preferences"][0]["state"] = "deprecated"
        done = threading.Event()

        def read() -> None:
            client.user("u1").segment("settings").get_all()  # logs a deprecation, and the logger reads again
            done.set()

        thread = threading.Thread(target=read, daemon=True)
        thread.start()
        self.assertTrue(done.wait(10), "the read did not finish: the lock was held while the logger ran")


if __name__ == "__main__":
    unittest.main()
