package dev.prefbase

import java.io.IOException
import java.net.HttpURLConnection
import java.net.ProtocolException
import java.net.URL

/** One HTTP request of the SDK. Its `toString` names the method only: a header holds the token. */
public class PrefbaseRequest(
    public val method: String,
    public val url: String,
    /** `Authorization`, `Accept`, and for some requests `Content-Type`, `If-None-Match` or `If-Match`. */
    public val headers: Map<String, String>,
    /** The JSON body as UTF-8, or null. */
    public val body: ByteArray?,
    /** How long the request may take, in milliseconds. */
    public val timeoutMillis: Int,
) {
    override fun toString(): String = "PrefbaseRequest($method)"
}

/** What the SDK reads of an answer: the status, the `ETag` header and the body as text ("" when there is none). */
public class PrefbaseResponse(
    public val status: Int,
    public val etag: String?,
    public val body: String,
)

/**
 * Sends one request and returns the answer, whatever its status. It throws `IOException` when no answer arrives
 * (`SocketTimeoutException` for a timeout). The default is [UrlConnectionTransport]. Pass another one for a proxy,
 * a test, or a JVM that cannot send PATCH (README, "On the JVM").
 */
public fun interface PrefbaseTransport {
    @Throws(IOException::class)
    public fun send(request: PrefbaseRequest): PrefbaseResponse
}

/**
 * The default transport: `HttpURLConnection`, which Android and the JVM both have.
 * - It sets no cache and follows no redirect, so a 304 is the server's and the token goes to one host only.
 * - A write has a fixed length, so the connection never sends it twice by itself.
 * - The timeout applies to the connect and to each read, not to the whole request.
 */
public class UrlConnectionTransport : PrefbaseTransport {
    override fun send(request: PrefbaseRequest): PrefbaseResponse {
        val connection = URL(request.url).openConnection() as HttpURLConnection
        try {
            connection.connectTimeout = request.timeoutMillis
            connection.readTimeout = request.timeoutMillis
            connection.useCaches = false
            connection.instanceFollowRedirects = false
            setMethod(connection, request.method)
            for ((name, value) in request.headers) connection.setRequestProperty(name, value)
            val body = request.body
            if (body != null) {
                connection.doOutput = true
                connection.setFixedLengthStreamingMode(body.size)
                connection.outputStream.use { it.write(body) }
            }
            val status = connection.responseCode
            val stream = if (status >= 400) connection.errorStream else connection.inputStream
            val text = stream?.use { it.readBytes().toString(Charsets.UTF_8) } ?: ""
            return PrefbaseResponse(status, connection.getHeaderField("ETag"), text)
        } catch (e: IOException) {
            connection.disconnect()
            throw e
        }
    }

    private fun setMethod(connection: HttpURLConnection, method: String) {
        try {
            connection.requestMethod = method
            return
        } catch (e: ProtocolException) {
            if (method != "PATCH") throw e
        }
        // Android's HttpURLConnection sends PATCH. The JDK's refuses it, so set the field it checks. JDK 16 and later
        // allow this only with --add-opens=java.base/java.net=ALL-UNNAMED. An HTTPS connection of the JDK keeps the
        // method elsewhere, and the check below catches that.
        try {
            val field = HttpURLConnection::class.java.getDeclaredField("method")
            field.isAccessible = true
            field.set(connection, method)
        } catch (e: Exception) {
            // The check below reports it.
        }
        if (connection.requestMethod != method) {
            throw ProtocolException(
                "this JVM's HttpURLConnection cannot send PATCH: start the JVM with " +
                    "--add-opens=java.base/java.net=ALL-UNNAMED or pass a transport",
            )
        }
    }
}

/** Encodes a path part as JavaScript's `encodeURIComponent` does, so a space is `%20` and `/` is `%2F`. */
internal fun encodePathPart(part: String): String {
    val out = StringBuilder()
    for (byte in part.toByteArray(Charsets.UTF_8)) {
        val b = byte.toInt() and 0xff
        val c = b.toChar()
        if (c in 'A'..'Z' || c in 'a'..'z' || c in '0'..'9' || c in "-_.!~*'()") {
            out.append(c)
        } else {
            out.append('%').append(HEX[b shr 4]).append(HEX[b and 0x0f])
        }
    }
    return out.toString()
}

private const val HEX = "0123456789ABCDEF"

/** Removes the token from a text, in case a transport or a server repeats it. */
internal fun redact(text: String, token: String): String = text.replace(token, "[token]")
