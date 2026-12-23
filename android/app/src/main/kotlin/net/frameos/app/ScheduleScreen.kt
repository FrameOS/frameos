package net.frameos.app

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TimeInput
import androidx.compose.material3.rememberTimePickerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import java.util.Locale
import net.frameos.kit.contracts.ButtonBindings
import net.frameos.kit.models.InstalledScene
import net.frameos.kit.services.FrameSchedule
import net.frameos.kit.services.ScheduleEvent
import net.frameos.kit.services.saveSchedule
import net.frameos.kit.services.schedule

/** When the frame switches scenes by itself (`frame.schedule`). The iOS app's ScheduleView. */
@Composable
fun ScheduleScreen(app: AppModel, model: FrameModel, back: () -> Unit) {
    val frame = model.frame
    val service = app.service
    if (frame == null || service == null) {
        Missing("Schedule", false, "This frame is gone.", back)
        return
    }
    var schedule by rememberPageState("schedule") { service.schedule(frame) }
    var changed by rememberPageState("changed") { false }
    var adding by rememberSaveable { mutableStateOf(false) }
    val scenes = model.listedScenes
    fun change(next: FrameSchedule) {
        schedule = next
        changed = true
    }

    Page("Schedule", back) {
        section("on") {
            SwitchRow("Schedule on", !schedule.disabled) { change(schedule.copy(disabled = !it)) }
        }
        section("events", "Events", "Times are the frame's own time zone.") {
            if (schedule.events.isEmpty()) Text("Nothing scheduled.", color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        scheduleRows(schedule, scenes, ::change)
        row("add") {
            TextButton(onClick = { adding = true }) {
                Icon(painterResource(R.drawable.ic_add), null)
                Text("Add", Modifier.padding(start = 8.dp))
            }
        }
        section("save") {
            BusyButton("Save", Modifier.fillMaxWidth(), enabled = changed) {
                val saving = schedule
                app.launch("Save schedule", {
                    service.saveSchedule(frame, saving).also { changed = false }
                }) { app.reloadFrame(frame.id) }.join()
            }
        }
    }

    if (adding) {
        AddScheduleEventDialog(scenes, dismiss = { adding = false }) { event ->
            change(schedule.copy(events = (schedule.events + event).sortedWith(compareBy({ it.hour }, { it.minute }))))
        }
    }
}

private fun LazyListScope.scheduleRows(schedule: FrameSchedule, scenes: List<InstalledScene>, change: (FrameSchedule) -> Unit) {
    // A loop is one row: its switch and its deletion are all its entries'.
    ScheduleEvent.rows(schedule.events).forEachIndexed { index, turns ->
        val event = turns.first()
        row("event:$index:${event.id}") {
            Row(Modifier.fillMaxWidth().padding(vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text(
                            String.format(Locale.ROOT, "%02d:%02d", event.hour, event.minute),
                            style = MaterialTheme.typography.titleMedium.copy(fontFeatureSettings = "tnum"),
                            fontWeight = FontWeight.SemiBold,
                        )
                        Text(ScheduleEvent.weekdayNames.getOrElse(event.weekday) { "" }, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    Text(describe(turns, scenes), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                Switch(checked = !event.disabled, onCheckedChange = { on ->
                    change(schedule.copy(events = schedule.events.map { if (it in turns) it.disabled(!on) else it }))
                })
                IconButton(onClick = { change(schedule.copy(events = schedule.events.filter { it !in turns })) }) {
                    Icon(painterResource(R.drawable.ic_delete), "Delete")
                }
            }
        }
    }
}

private fun describe(turns: List<ScheduleEvent>, scenes: List<InstalledScene>): String {
    val first = turns.first()
    if (first.event != "setCurrentScene") return ButtonBindings.actionTitles[first.event] ?: first.event
    val names = turns.joinToString(", ") { event ->
        scenes.firstOrNull { it.id == event.sceneId || it.storeSceneId == event.sceneId }?.name ?: event.sceneId ?: "a scene"
    }
    return if (first.loop == null) "Show $names" else "Loop $names, ${first.every / turns.size} min each"
}

/** A time, the days, and the scene to show then. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun AddScheduleEventDialog(scenes: List<InstalledScene>, dismiss: () -> Unit, add: (ScheduleEvent) -> Unit) {
    val time = rememberTimePickerState(initialHour = 8, initialMinute = 0, is24Hour = true)
    var weekday by rememberSaveable { mutableIntStateOf(0) }
    var sceneId by rememberSaveable { mutableStateOf("") }
    AlertDialog(
        onDismissRequest = dismiss,
        title = { Text("Add to schedule") },
        text = {
            Column(Modifier.heightIn(min = 120.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                TimeInput(time)
                ChoiceRow("Days", ScheduleEvent.weekdayNames.mapIndexed { index, name -> Choice(index, name) }, weekday) { weekday = it }
                ChoiceRow("Scene", listOf(Choice("", "Choose")) + scenes.map { Choice(it.id, it.name) }, sceneId) { sceneId = it }
            }
        },
        confirmButton = {
            TextButton(onClick = {
                dismiss()
                add(ScheduleEvent.new(sceneId, time.hour, time.minute, weekday))
            }, enabled = sceneId.isNotEmpty()) { Text("Add") }
        },
        dismissButton = { TextButton(onClick = dismiss) { Text("Cancel") } },
    )
}
