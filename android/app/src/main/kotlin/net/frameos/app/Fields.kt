package net.frameos.app

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DatePicker
import androidx.compose.material3.DatePickerDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedSecureTextField
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Slider
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberDatePickerState
import androidx.compose.material3.rememberSliderState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withLink
import androidx.compose.ui.unit.dp
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneOffset
import java.util.Locale
import net.frameos.kit.contracts.SceneField
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.bool
import net.frameos.kit.core.isNull
import net.frameos.kit.core.string

/** A field's value as text: a string as it is, a number or a boolean as JSON writes it, an object as JSON. */
fun fieldText(value: JsonValue?): String = when {
    value == null || value.isNull -> ""
    value is JsonValue.Obj || value is JsonValue.Arr -> value.encode()
    else -> value.string.orEmpty()
}

/**
 * One public field, drawn for its type (the SPA's StateFieldInput for the
 * types a phone can edit; the rest as text). The iOS app's SceneFieldEditor.
 */
@Composable
fun SceneFieldEditor(field: SceneField, value: JsonValue, onChange: (JsonValue) -> Unit) {
    val text = fieldText(value)
    val setText: (String) -> Unit = { onChange(JsonValue.Str(it)) }
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        when (field.type) {
            "boolean" -> SwitchRow(field.label, value.bool ?: false) { onChange(JsonValue.Bool(it)) }
            "select" -> {
                val choices = field.options.map { Choice(it.value, it.label) }
                // A value the options no longer have stays as it is until changed.
                val extra = if (text.isNotEmpty() && choices.none { it.value == text }) listOf(Choice(text, text)) else emptyList()
                ChoiceRow(field.label, choices + extra, text, onSelect = setText)
            }
            "integer", "float" -> Row(verticalAlignment = Alignment.CenterVertically) {
                // A number is short: the label gets the room.
                Text(field.label, Modifier.weight(1f), maxLines = 2)
                OutlinedTextField(
                    text, setText, Modifier.width(120.dp),
                    placeholder = field.placeholder?.let { { Text(it) } },
                    singleLine = true,
                    textStyle = MaterialTheme.typography.bodyLarge.copy(textAlign = TextAlign.End),
                    keyboardOptions = KeyboardOptions(keyboardType = if (field.type == "float") KeyboardType.Decimal else KeyboardType.Number),
                )
            }
            "color" -> ColorField(field.label, text, setText)
            "text", "json" -> OutlinedTextField(
                text, setText, Modifier.fillMaxWidth(),
                label = { Text(field.label) },
                placeholder = field.placeholder?.let { { Text(it) } },
                minLines = 3, maxLines = 10,
                textStyle = if (field.type == "json") {
                    MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace)
                } else {
                    MaterialTheme.typography.bodyLarge
                },
            )
            "date" -> DateField(field.label, text, setText)
            else -> if (field.secret) {
                SecretField(field.label, text, setText)
            } else {
                OutlinedTextField(
                    text, setText, Modifier.fillMaxWidth(),
                    label = { Text(field.label) },
                    placeholder = { Text(field.placeholder ?: field.label) },
                    singleLine = true,
                )
            }
        }
        field.hint?.takeIf { it.isNotEmpty() }?.let {
            Text(withLinks(it), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

/** A field's words with its Markdown links (`[text](https://…)`) made links, as the iOS app's Text draws them. */
fun withLinks(text: String): AnnotatedString = buildAnnotatedString {
    var at = 0
    for (match in markdownLink.findAll(text)) {
        append(text.substring(at, match.range.first))
        val (words, url) = match.destructured
        withLink(LinkAnnotation.Url(url, TextLinkStyles(SpanStyle(textDecoration = TextDecoration.Underline)))) { append(words) }
        at = match.range.last + 1
    }
    append(text.substring(at))
}

private val markdownLink = Regex("""\[([^\]]+)]\((https?://[^)\s]+)\)""")

@Composable
private fun SecretField(label: String, text: String, onChange: (String) -> Unit) {
    val state = rememberTextFieldState(text)
    LaunchedEffect(state) {
        snapshotFlow { state.text.toString() }.collect { if (it != text) onChange(it) }
    }
    OutlinedSecureTextField(state, Modifier.fillMaxWidth(), label = { Text(label) })
}

/** `#rrggbb` (or `#rgb`) as a color; null for anything else. */
fun parseHexColor(hex: String): Color? {
    var text = hex.trim().removePrefix("#")
    if (text.length == 3) text = text.map { "$it$it" }.joinToString("")
    if (text.length != 6) return null
    val value = text.toIntOrNull(16) ?: return null
    return Color(0xFF000000.toInt() or value)
}

fun hexString(color: Color): String {
    fun channel(value: Float) = (value * 255).toInt().coerceIn(0, 255)
    return String.format(Locale.ROOT, "#%02x%02x%02x", channel(color.red), channel(color.green), channel(color.blue))
}

/** A color: its swatch (tap for the picker) and its hex. */
@Composable
private fun ColorField(label: String, text: String, onChange: (String) -> Unit) {
    var picking by remember { mutableStateOf(false) }
    val color = parseHexColor(text)
    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(label, Modifier.weight(1f))
        OutlinedTextField(text, onChange, Modifier.width(120.dp), singleLine = true, placeholder = { Text("#000000") })
        Box(
            Modifier.padding(start = 8.dp).size(36.dp).background(color ?: Color.Black, RoundedCornerShape(8.dp))
                .border(1.dp, MaterialTheme.colorScheme.outline, RoundedCornerShape(8.dp))
                .clickable(onClickLabel = "Pick a color", role = Role.Button) { picking = true },
        )
    }
    if (picking) ColorDialog(color ?: Color.Black, dismiss = { picking = false }) { onChange(hexString(it)) }
}

/** Hue, saturation and brightness, the color shown as it is picked. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ColorDialog(initial: Color, dismiss: () -> Unit, picked: (Color) -> Unit) {
    val start = remember {
        FloatArray(3).also {
            android.graphics.Color.RGBToHSV((initial.red * 255).toInt(), (initial.green * 255).toInt(), (initial.blue * 255).toInt(), it)
        }
    }
    val hue = rememberSliderState(start[0], 0, 0f..360f)
    val saturation = rememberSliderState(start[1])
    val brightness = rememberSliderState(start[2])
    val color = Color(android.graphics.Color.HSVToColor(floatArrayOf(hue.value, saturation.value, brightness.value)))
    AlertDialog(
        onDismissRequest = dismiss,
        title = { Text("Color") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Box(Modifier.fillMaxWidth().size(56.dp).background(color, RoundedCornerShape(10.dp)))
                Text("Hue")
                Slider(hue, onValueChange = { hue.value = it })
                Text("Saturation")
                Slider(saturation, onValueChange = { saturation.value = it })
                Text("Brightness")
                Slider(brightness, onValueChange = { brightness.value = it })
                Text(hexString(color), color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        },
        confirmButton = {
            TextButton(onClick = {
                dismiss()
                picked(color)
            }) { Text("Done") }
        },
        dismissButton = { TextButton(onClick = dismiss) { Text("Cancel") } },
    )
}

/** A day, written `yyyy-mm-dd` as the frame reads it. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun DateField(label: String, text: String, onChange: (String) -> Unit) {
    var picking by remember { mutableStateOf(false) }
    val day = try {
        LocalDate.parse(text.trim())
    } catch (_: Exception) {
        null
    }
    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).clickable(onClickLabel = label) { picking = true }, verticalAlignment = Alignment.CenterVertically) {
        Text(label, Modifier.weight(1f))
        Text(day?.toString() ?: "Choose", color = MaterialTheme.colorScheme.primary)
    }
    if (picking) {
        val state = rememberDatePickerState(
            initialSelectedDateMillis = (day ?: LocalDate.now()).atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli(),
        )
        DatePickerDialog(
            onDismissRequest = { picking = false },
            confirmButton = {
                TextButton(onClick = {
                    picking = false
                    state.selectedDateMillis?.let { onChange(Instant.ofEpochMilli(it).atZone(ZoneOffset.UTC).toLocalDate().toString()) }
                }) { Text("Done") }
            },
            dismissButton = { TextButton(onClick = { picking = false }) { Text("Cancel") } },
        ) { DatePicker(state) }
    }
}

/** A scene's or a layout's form: the fields to draw, each its value from [value], every change to [onChange]. */
@Composable
fun SceneFields(fields: List<SceneField>, value: (SceneField) -> JsonValue, onChange: (SceneField, JsonValue) -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        for (field in fields) SceneFieldEditor(field, value(field)) { onChange(field, it) }
    }
}
