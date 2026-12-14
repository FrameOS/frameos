package net.frameos.kit.contracts

import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.bool
import net.frameos.kit.core.double
import net.frameos.kit.core.get
import net.frameos.kit.core.items
import net.frameos.kit.core.obj
import net.frameos.kit.core.strictNumber
import net.frameos.kit.core.strictString
import net.frameos.kit.core.string
import net.frameos.kit.models.Frame

/**
 * docs/deploy-progress-contract.json, as the generator hands it to the app
 * (deploy-progress-contract.json). The same tables the SPA reads from
 * deployProgress.gen.ts.
 */
class DeployProgressContract internal constructor(source: JsonValue) {
    class Stage internal constructor(value: JsonValue) {
        val label: String = value["label"].string.orEmpty()
        val staleAfterSeconds: Double = value["staleAfterSeconds"].double ?: 0.0
        val freshWhileSleeping: Boolean = value["freshWhileSleeping"].bool == true
    }

    class Kind internal constructor(value: JsonValue) {
        val label: String = value["label"].string.orEmpty()
        val stages: List<String> = value["stages"].items.mapNotNull { it["stage"].string }
    }

    val doneShownSeconds: Double = source["record"]["doneShownSeconds"].double ?: 0.0
    val errorShownSeconds: Double = source["record"]["errorShownSeconds"].double ?: 0.0
    val wakeGraceSeconds: Double = source["record"]["wakeGraceSeconds"].double ?: 0.0
    val stages: Map<String, Stage> = source["stages"].obj.orEmpty().mapValues { Stage(it.value) }
    val kinds: Map<String, Kind> = source["kinds"].obj.orEmpty().mapValues { Kind(it.value) }

    companion object {
        val shared: DeployProgressContract by lazy { DeployProgressContract(Contracts.load("deploy-progress-contract.json")) }
    }
}

/** The deploy / update / restart in flight, as the frame page and the list draw it. */
data class DeployProgressView(
    val kind: String,
    val kindLabel: String,
    val stage: String,
    val status: Status,
    val label: String,
    val detail: String?,
    val error: String?,
    val caption: String,
    val title: String,
    val percent: Int,
    val startedAt: Double,
    val at: Double,
) {
    enum class Status(val wire: String) { RUNNING("running"), DONE("done"), ERROR("error") }
}

data class DeployProgressStep(val stage: String, val label: String, val state: State, val detail: String? = null) {
    enum class State { DONE, CURRENT, PENDING, ERROR }
}

/**
 * Reads the record the control plane keeps in `deploy_progress`. A port of the
 * SPA's `frameDeployProgress` (frontend/src/decorators/frame.tsx); the stale
 * and percent sections of docs/deploy-progress-fixtures.json and the cases of
 * docs/frame-status-fixtures.json replay on both.
 */
object DeployProgress {
    private val doneWords = mapOf(
        "restart" to "restarted",
        "reboot" to "rebooted",
        "upgrade" to "updated",
        "firmware" to "firmware updated",
        "virtual" to "rendered",
    )
    private val errorWords = mapOf("backend_managed" to "a self-hosted backend controls this frame")

    fun view(
        frame: Frame, now: Double = FrameTime.nowMs(), contract: DeployProgressContract = DeployProgressContract.shared,
    ): DeployProgressView? {
        val record = frame.deployProgress
        val kind = record["kind"].strictString ?: return null
        val stage = record["stage"].strictString ?: return null
        val kindSpec = contract.kinds[kind] ?: return null
        val at = FrameTime.parse(record["at"]) ?: return null
        val ageMs = now - at
        val status = DeployProgressView.Status.entries.firstOrNull { it.wire == record["status"].strictString }
            ?: DeployProgressView.Status.RUNNING
        val stageIndex = kindSpec.stages.indexOf(stage)
        val stageSpec = contract.stages[stage]
        val shownMs = 1000 * when (status) {
            DeployProgressView.Status.RUNNING -> {
                if (stageSpec == null || stageIndex < 0) return null
                val wakeAt = FrameTime.parse(frame.nextWakeAt)
                val sleeping = stageSpec.freshWhileSleeping && wakeAt != null && now < wakeAt + contract.wakeGraceSeconds * 1000
                if (sleeping) Double.POSITIVE_INFINITY else stageSpec.staleAfterSeconds
            }
            DeployProgressView.Status.DONE -> contract.doneShownSeconds
            DeployProgressView.Status.ERROR -> contract.errorShownSeconds
        }
        if (ageMs > shownMs) return null

        val running = status == DeployProgressView.Status.RUNNING
        val detail = record["detail"].strictString?.ifEmpty { null }
        val error = record["error"].strictString?.ifEmpty { null }?.let { errorWords[it] ?: it }
        val current = record["progress"]["current"].strictNumber
        val total = record["progress"]["total"].strictNumber
        val counted = current != null && total != null && total > 0
        val fraction = if (counted) (current / total).coerceIn(0.0, 1.0) else 0.3
        // Multiplied first, as the SPA does: 57 of 200 is 28.5 and rounds up.
        val done = if (counted) "${FrameTime.jsRound(100 * current / total)}%" else null
        val percent = when {
            status == DeployProgressView.Status.DONE -> 100
            stageIndex < 0 -> 0
            else -> FrameTime.jsRound(100 * (stageIndex + fraction) / kindSpec.stages.size)
        }
        val label = when (status) {
            DeployProgressView.Status.DONE -> doneWords[kind] ?: "deployed"
            DeployProgressView.Status.ERROR -> "failed"
            DeployProgressView.Status.RUNNING -> stageSpec?.label ?: stage
        }
        val caption = when (status) {
            DeployProgressView.Status.ERROR -> "$label: ${error ?: "deploy did not complete"}"
            DeployProgressView.Status.DONE -> joined(label, detail)
            DeployProgressView.Status.RUNNING -> joined(label, done ?: detail)
        }
        return DeployProgressView(
            kind = kind, kindLabel = kindSpec.label, stage = stage, status = status, label = label, detail = detail,
            error = error, caption = caption,
            title = joined(kindSpec.label, if (running) label else caption, if (running) detail else null),
            percent = percent, startedAt = FrameTime.parse(record["started_at"]) ?: at, at = at,
        )
    }

    private fun joined(vararg parts: String?) = parts.filterNot { it.isNullOrEmpty() }.joinToString(" · ")

    /** The deploy drawer's step list (the SPA's frameDeployProgressSteps). */
    fun steps(
        frame: Frame, now: Double = FrameTime.nowMs(), contract: DeployProgressContract = DeployProgressContract.shared,
    ): List<DeployProgressStep> {
        val view = view(frame, now, contract) ?: return emptyList()
        val stages = contract.kinds[view.kind]?.stages ?: return emptyList()
        val current = if (view.status == DeployProgressView.Status.DONE) stages.size else stages.indexOf(view.stage)
        return stages.mapIndexed { index, stage ->
            val label = (contract.stages[stage]?.label ?: stage).replaceFirstChar(Char::uppercaseChar)
            when {
                index < current -> DeployProgressStep(stage, label, DeployProgressStep.State.DONE)
                index > current -> DeployProgressStep(stage, label, DeployProgressStep.State.PENDING)
                view.status == DeployProgressView.Status.ERROR ->
                    DeployProgressStep(stage, label, DeployProgressStep.State.ERROR, view.error)
                else ->
                    DeployProgressStep(stage, label, DeployProgressStep.State.CURRENT, view.caption.takeIf { it != view.label })
            }
        }
    }

    fun isRunning(frame: Frame, now: Double = FrameTime.nowMs()): Boolean =
        view(frame, now)?.status == DeployProgressView.Status.RUNNING
}
