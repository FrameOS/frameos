package net.frameos.kit.contracts

import kotlin.test.Test
import kotlin.test.assertEquals
import net.frameos.kit.RepoFixtures
import net.frameos.kit.core.bool
import net.frameos.kit.core.get
import net.frameos.kit.core.int
import net.frameos.kit.core.items
import net.frameos.kit.core.nonNull
import net.frameos.kit.core.string
import net.frameos.kit.frameOf
import okhttp3.HttpUrl.Companion.toHttpUrl

/**
 * The Android runner of docs/add-frame-fixtures.json: what the web's Add frame
 * forms decide, the app's decide the same.
 */
class AddFrameTest {
    private val fixtures = RepoFixtures.json("docs/add-frame-fixtures.json")

    private fun cases(section: String) = RepoFixtures.cases(fixtures, section)

    @Test
    fun `what the frame's QR code says, pasted`() {
        for (case in cases("adoptPaste")) {
            val expected = case["expected"].nonNull?.let {
                AdoptFrame.Pasted(it["host"].string.orEmpty(), it["port"].string.orEmpty(), it["code"].string.orEmpty())
            }
            assertEquals(expected, AdoptFrame.paste(case["input"].string.orEmpty()), case["input"].string)
        }
        val typed = AdoptFrame(method = AdoptFrame.Method.LOGIN, port = "80")
        assertEquals(typed.copy(host = "10.0.0.42"), typed.typeHost("10.0.0.42"))
        assertEquals(AdoptFrame(host = "10.0.0.42", port = "8787", code = "123456"), typed.typeHost("10.0.0.42:8787 123 456"))
    }

    @Test
    fun `codes and addresses as typed`() {
        for (case in cases("adoptCode")) {
            assertEquals(case["expected"].string, AdoptFrame.codeInput(case["input"].string.orEmpty()), case["input"].string)
        }
        for (case in cases("loopback")) {
            assertEquals(case["expected"].bool, AdoptFrame.isLoopback(case["input"].string.orEmpty()), case["input"].string)
        }
        for (case in cases("linkCode")) {
            val code = LinkCode.input(case["input"].string.orEmpty())
            assertEquals(case["expected"].string, code, case["input"].string)
            assertEquals(case["whole"].bool, LinkCode.isWhole(code), case["input"].string)
        }
    }

    @Test
    fun `what a backend is sent`() {
        for (case in cases("adoptRequest")) {
            fun field(key: String) = case["fields"][key].string.orEmpty()
            val adoption = AdoptFrame(
                method = AdoptFrame.Method.entries.first { it.wire == field("method") }, host = field("host"), port = field("port"),
                code = field("code"), adminUser = field("adminUser"), adminPassword = field("adminPass"),
                serverHost = field("serverHost"), name = field("name"),
            )
            assertEquals(case["canSubmit"].bool, adoption.canSubmit, case["name"].string)
            case["body"]?.let { assertEquals(it, adoption.requestBody, case["name"].string) }
        }
    }

    @Test
    fun `where a new frame finds its backend`() {
        for (case in cases("serverHost")) {
            val host = ServerAddress.newFrameServerHost(case["reached"].string.orEmpty().toHttpUrl(), case["defaults"])
            assertEquals(case["expected"].string, host, case.encode())
        }
    }

    @Test
    fun `the frame just linked`() {
        for (case in cases("enrolled")) {
            val found = EnrolledFrame.find(case["frames"].items.map(::frameOf), case["known"].items.mapNotNull { it.string }.toSet())
            assertEquals(case["expected"].string, found?.id, case["name"].string)
        }
    }

    @Test
    fun `what a virtual frame is offered`() {
        val sizes = cases("virtualSizes").map { VirtualFrame.Size(it["label"].string.orEmpty(), it["width"].int ?: 0, it["height"].int ?: 0) }
        assertEquals(sizes, VirtualFrame.sizes)
        val colors = cases("virtualColors").map { VirtualFrame.ColorMode(it["value"].string.orEmpty(), it["label"].string.orEmpty()) }
        assertEquals(colors, VirtualFrame.colorModes)
    }
}
