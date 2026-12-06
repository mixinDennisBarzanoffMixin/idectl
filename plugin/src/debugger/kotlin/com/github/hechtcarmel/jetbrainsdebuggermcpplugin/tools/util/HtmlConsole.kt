package com.github.hechtcarmel.jetbrainsdebuggermcpplugin.tools.util

import com.intellij.execution.ui.ConsoleView
import com.intellij.openapi.application.EDT
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/** Reads the console's retained nodes, including collapsed older messages, without expanding them. */
internal object HtmlConsole {
    fun supports(console: ConsoleView) = console.javaClass.name == "com.intellij.javascript.debugger.console.WebConsoleView"

    suspend fun read(console: ConsoleView): String = withContext(Dispatchers.EDT) { suspendCancellableCoroutine { continuation ->
        try {
            val history = console.javaClass.getMethod("access\$getHistoryView\$p", console.javaClass).invoke(null, console)
            val panel = history.javaClass.getMethod("access\$getHtmlPanel\$p", history.javaClass).invoke(null, history)
            val script = """
                WebConsole.instance().idectlSnapshot = function () {
                  function text(node) {
                    if (node.class && Array.isArray(node.class.savedMessages)) return node.class.savedMessages.map(text).join('\n');
                    return node.textContent;
                  }
                  return Array.from(this.messageContainer.children).map(text).join('\n');
                };
            """.trimIndent()
            panel.javaClass.getMethod("executeScript", String::class.java).invoke(panel, script)
            val callback: (String) -> Unit = { value -> if (continuation.isActive) continuation.resume(value) }
            panel.javaClass.getMethod("callJS", String::class.java, Array<Any>::class.java, kotlin.jvm.functions.Function1::class.java)
                .invoke(panel, "idectlSnapshot", emptyArray<Any>(), callback)
        } catch (error: Exception) {
            if (continuation.isActive) continuation.resumeWithException(error)
        }
    } }
}
