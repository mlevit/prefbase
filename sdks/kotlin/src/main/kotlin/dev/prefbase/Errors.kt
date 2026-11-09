package dev.prefbase

/**
 * The server refused a request: it answered with a 4xx status. The fields come from the error body
 * `{ error, code, key?, expected?, hint }`. A write that fails validation has `code` `invalid_type`, `not_in_enum`,
 * `out_of_range` and so on, with the preference `key` and what was `expected`. A 412 `revision_mismatch` means: read
 * the segment again, then write with the new revision.
 */
public class PrefbaseException internal constructor(
    message: String,
    public val status: Int,
    /** The server's error code, or `http_<status>` when the answer had no error body. */
    public val code: String,
    public val key: String?,
    public val expected: String?,
    /** A one-line hint of the server, or "". */
    public val hint: String,
) : RuntimeException(message)

/**
 * The SDK could not get an answer. A read throws it only when no fallback exists. A write throws it when the request
 * fails, times out or the server answers 5xx. After a timeout the write may still have happened: read the segment
 * again to see. The SDK never queues or retries a write. It keeps no cause, only text without the token.
 */
public class PrefbaseUnavailableException internal constructor(
    message: String,
    /** A short description of the failure, with the token removed. */
    public val reason: String,
    /** The HTTP status, when the server answered. */
    public val status: Int?,
) : RuntimeException(message)
