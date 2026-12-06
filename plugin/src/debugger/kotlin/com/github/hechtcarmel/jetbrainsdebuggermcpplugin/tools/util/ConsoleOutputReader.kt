package com.github.hechtcarmel.jetbrainsdebuggermcpplugin.tools.util

import com.github.hechtcarmel.jetbrainsdebuggermcpplugin.tools.ToolExecutionError
import com.github.hechtcarmel.jetbrainsdebuggermcpplugin.tools.models.ConsoleOutputResult
import com.intellij.execution.console.ConsoleViewWrapperBase
import com.intellij.execution.console.DuplexConsoleView
import com.intellij.execution.console.LanguageConsoleView
import com.intellij.execution.ui.ConsoleView
import com.intellij.openapi.actionSystem.CustomizedDataContext
import com.intellij.openapi.actionSystem.DataContext
import com.intellij.openapi.actionSystem.LangDataKeys
import com.intellij.openapi.actionSystem.UiDataProvider
import com.intellij.openapi.editor.Document
import com.intellij.openapi.editor.EditorFactory
import com.intellij.openapi.editor.EditorKind
import com.intellij.openapi.util.TextRange
import com.intellij.terminal.TerminalExecutionConsole
import java.util.Collections
import java.util.IdentityHashMap
import javax.swing.SwingUtilities

/** Reads the selected console's retained buffer on the EDT, without changing execution or focus. */
internal object ConsoleOutputReader {
    fun read(console: ConsoleView, sessionId: String, lines: Int, offset: Int, maxChars: Int): ConsoleOutputResult {
        val view = unwrap(console)
        if (view is TerminalExecutionConsole) {
            val buffer = view.terminalWidget.terminalTextBuffer
            if (!buffer.tryLock()) throw ToolExecutionError("Terminal console buffer is busy; retry the snapshot")
            val text = try {
                (buffer.historyLinesStorage.map { it.text } + buffer.getScreenLines()).joinToString("\n").trimEnd()
            } finally {
                buffer.unlock()
            }
            return page(EditorFactory.getInstance().createDocument(text), sessionId, lines, offset, maxChars,
                view.hasDeferredOutput(), view.isOutputPaused)
        }
        val editor = if (view is LanguageConsoleView) {
            view.historyViewer
        } else {
            val component = view.component
            EditorFactory.getInstance().allEditors.singleOrNull {
                !it.isDisposed && it.editorKind == EditorKind.CONSOLE &&
                    SwingUtilities.isDescendingFrom(it.component, component)
            }
        }
        if (editor == null || editor.isDisposed) {
            throw ToolExecutionError("Console output is not available as text for this debugger (${view.javaClass.name})")
        }
        return page(editor.document, sessionId, lines, offset, maxChars, view.hasDeferredOutput(), view.isOutputPaused)
    }

    internal fun unwrap(console: ConsoleView): ConsoleView {
        val visited = Collections.newSetFromMap(IdentityHashMap<ConsoleView, Boolean>())
        var view = console
        while (visited.add(view)) {
            view = when (view) {
                is ConsoleViewWrapperBase -> view.delegate
                is DuplexConsoleView<*, *> -> view.primaryConsoleView
                else -> {
                    val component = view.component
                    val provider = (view as? UiDataProvider) ?: (component as? UiDataProvider)
                    val nested = provider?.let {
                        val context = CustomizedDataContext.withSnapshot(DataContext.EMPTY_CONTEXT) { sink ->
                            sink.uiDataSnapshot(it)
                        }
                        LangDataKeys.CONSOLE_VIEW.getData(context)
                    } as? ConsoleView
                    if (nested == null || nested === view) return view
                    if (!SwingUtilities.isDescendingFrom(nested.component, component)) {
                        throw ToolExecutionError("Console output is not available: console provider returned a foreign view")
                    }
                    nested
                }
            }
        }
        throw ToolExecutionError("Console output is not available: cyclic console wrapper")
    }

    internal fun page(
        document: Document,
        sessionId: String,
        lines: Int,
        offset: Int,
        maxChars: Int,
        deferred: Boolean = false,
        paused: Boolean = false
    ): ConsoleOutputResult {
        val length = document.textLength
        val chars = document.immutableCharSequence
        val totalLines = if (length == 0) 0 else document.lineCount - if (chars[length - 1] == '\n') 1 else 0
        val endLine = (totalLines - offset).coerceAtLeast(0)
        val firstLine = (endLine - lines).coerceAtLeast(0)
        if (endLine == 0) {
            return ConsoleOutputResult(
                sessionId = sessionId,
                output = "",
                totalLines = totalLines,
                startLine = 0,
                endLine = 0,
                hasMore = false,
                truncated = false,
                hasDeferredOutput = deferred,
                outputPaused = paused
            )
        }
        val pageStart = document.getLineStartOffset(firstLine)
        val end = if (endLine < document.lineCount) document.getLineStartOffset(endLine) else length
        var start = maxOf(pageStart, end - maxChars)
        if (start in (pageStart + 1) until end && chars[start].isLowSurrogate() && chars[start - 1].isHighSurrogate()) start++
        return ConsoleOutputResult(
            sessionId = sessionId,
            output = document.getText(TextRange(start, end)),
            totalLines = totalLines,
            startLine = if (start == end) 0 else document.getLineNumber(start) + 1,
            endLine = if (start == end) 0 else endLine,
            hasMore = start > 0,
            truncated = start > pageStart,
            hasDeferredOutput = deferred,
            outputPaused = paused
        )
    }
}
