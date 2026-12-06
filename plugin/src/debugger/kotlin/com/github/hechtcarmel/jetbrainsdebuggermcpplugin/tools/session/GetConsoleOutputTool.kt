package com.github.hechtcarmel.jetbrainsdebuggermcpplugin.tools.session

import com.github.hechtcarmel.jetbrainsdebuggermcpplugin.tools.AbstractMcpTool
import com.github.hechtcarmel.jetbrainsdebuggermcpplugin.tools.ToolExecutionError
import com.github.hechtcarmel.jetbrainsdebuggermcpplugin.tools.util.ConsoleOutputReader
import com.github.hechtcarmel.jetbrainsdebuggermcpplugin.tools.util.HtmlConsole
import com.intellij.openapi.editor.EditorFactory
import com.intellij.openapi.project.Project
import io.modelcontextprotocol.kotlin.sdk.types.CallToolResult
import io.modelcontextprotocol.kotlin.sdk.types.ToolAnnotations
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.*

class GetConsoleOutputTool : AbstractMcpTool() {
    override val name = "get_console_output"
    override val description = "Read retained console text without changing execution, focus, filters or expanded objects. Offset skips newest lines; max_chars bounds UTF-16 output."
    override val annotations = ToolAnnotations(readOnlyHint = true)
    override val inputSchema = buildJsonObject {
        put("type", "object")
        putJsonObject("properties") {
            val (key, schema) = projectPathProperty()
            put(key, schema)
            val (id, value) = sessionIdProperty()
            put(id, value)
            put("lines", integerProperty("Newest lines to include", 100, 1, 1000))
            put("offset", integerProperty("Newest lines to skip", 0, 0))
            put("max_chars", integerProperty("Maximum UTF-16 characters", 20000, 1, 100000))
        }
    }
    override val outputSchema = buildJsonObject {
        put("type", "object")
        putJsonObject("properties") {
            for (key in listOf("sessionId", "output")) put(key, stringProperty(key))
            for (key in listOf("totalLines", "startLine", "endLine")) put(key, integerProperty(key))
            for (key in listOf("hasMore", "truncated", "hasDeferredOutput", "outputPaused")) put(key, booleanProperty(key))
        }
    }

    override suspend fun doExecute(project: Project, arguments: JsonObject): CallToolResult {
        val id = arguments["session_id"]?.jsonPrimitive?.contentOrNull
        val lines = number(arguments, "lines", 100, 1, 1000)
        val offset = number(arguments, "offset", 0, 0, Int.MAX_VALUE)
        val chars = number(arguments, "max_chars", 20000, 1, 100000)
        val (console, session) = onEdt {
            val selected = requireSession(project, id)
            val console = selected.consoleView ?: throw ToolExecutionError("No console available for this debug session")
            ConsoleOutputReader.unwrap(console) to getSessionId(selected)
        }
        val result = if (HtmlConsole.supports(console)) {
            val text = withTimeout(3000) { HtmlConsole.read(console) }
            onEdt { ConsoleOutputReader.page(EditorFactory.getInstance().createDocument(text), session, lines, offset, chars) }
        } else onEdt { ConsoleOutputReader.read(console, session, lines, offset, chars) }
        return createJsonResult(result)
    }

    private fun number(arguments: JsonObject, key: String, default: Int, min: Int, max: Int): Int {
        val value = arguments[key] ?: return default
        val number = value.jsonPrimitive.intOrNull ?: throw ToolExecutionError("$key must be an integer")
        if (number !in min..max) throw ToolExecutionError("$key must be between $min and $max")
        return number
    }
}
