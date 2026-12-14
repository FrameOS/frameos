package net.frameos.kit.core

import java.util.UUID

/**
 * The self-hosted backend's MCP server (`POST /api/mcp`, docs/mcp.md), used
 * for the few actions whose work is not one route: installing scenes (fresh
 * ids for every scene and node, references rewritten: the backend's
 * `duplicate_scenes`, the SPA's duplicateScenes.ts) and installing a photo
 * album. Calling the backend's own tool keeps that logic in one place instead
 * of adding a copy of it. The MCP takes the same sign-in as every route. (The
 * cloud's MCP takes API tokens only; the cloud's installs are single routes
 * anyway: `/scenes/add`, `/api/photos/scene`.)
 */
suspend fun ApiClient.mcpTool(name: String, arguments: Map<String, JsonValue> = emptyMap()): JsonValue {
    val body = jsonObject(
        "jsonrpc" to "2.0",
        "id" to UUID.randomUUID().toString(),
        "method" to "tools/call",
        "params" to mapOf("name" to name, "arguments" to arguments),
    )
    val request = request("POST", "/api/mcp", body = ApiClient.Body.Json(body), accept = "application/json, text/event-stream")
        .newBuilder().header("MCP-Protocol-Version", "2025-06-18").build()
    val answer = JsonValue.parseOrNull(send(request, timeoutSeconds = 180).text)
    answer["error"].nonNull?.let {
        throw ApiError(0, it["message"].string ?: "The backend refused it.", "mcp_error")
    }
    val result = answer["result"] ?: throw ApiError(0, "The backend gave no answer.")
    val text = result["content"].items.filter { it["type"].string == "text" }.mapNotNull { it["text"].string }.joinToString("\n")
    if (result["isError"].bool == true) throw ApiError(0, text.ifEmpty { "The backend refused it." }, "mcp_error")
    return result["structuredContent"].nonNull ?: JsonValue.parseOrNull(text) ?: JsonValue.Str(text)
}
