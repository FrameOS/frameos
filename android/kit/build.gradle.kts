plugins {
    alias(libs.plugins.kotlin.jvm)
}

dependencies {
    api(libs.coroutines.core)
    api(libs.okhttp)

    testImplementation(kotlin("test"))
    testImplementation(platform(libs.junit.bom))
    testImplementation(libs.coroutines.test)
    testImplementation(libs.okhttp.mockwebserver)
    testRuntimeOnly(libs.junit.launcher)
}

kotlin {
    compilerOptions {
        // Java 8's library, and no newer: all of it is in Android 8 (API 26),
        // the oldest the app runs on, so a call that is not there fails to
        // compile here and not on an old phone.
        jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_1_8
        freeCompilerArgs.add("-Xjdk-release=1.8")
        allWarningsAsErrors = true
    }
}

java {
    sourceCompatibility = JavaVersion.VERSION_1_8
    targetCompatibility = JavaVersion.VERSION_1_8
}

// The layout starters are 1.2 MB of JSON, written by
// frontend/scripts/generateLayoutStarters.mjs for the iOS app: the same file
// goes into this one, never a second copy of it in the repository.
val layoutStarters = rootDir.resolve("../ios/FrameOSKit/Sources/FrameOSKit/Generated/LayoutStarters.json")

tasks.processResources {
    inputs.file(layoutStarters)
    from(layoutStarters) { into("net/frameos/kit") }
}

tasks.test {
    useJUnitPlatform()
    // The tests read the repo's corpora and the SPA's sources where they lie
    // (RepoFixtures.kt), so a change to one of them runs the tests again.
    val repo = rootDir.resolve("..").canonicalFile
    systemProperty("frameos.repo", repo.path)
    inputs.files(
        fileTree(repo.resolve("docs")) { include("*-fixtures.json") },
        fileTree(repo.resolve("repo/scenes/samples")) { include("*/scenes.json") },
        repo.resolve("frontend/src/scenes/workspace/framePendingCommandsLogic.ts"),
        repo.resolve("frontend/src/utils/storeCategories.ts"),
        repo.resolve("frontend/src/utils/accelerometer.ts"),
    ).withPathSensitivity(PathSensitivity.RELATIVE)
    // Against a real plane, when one is named (README.md "Tests").
    val planes = listOf(
        "FRAMEOS_IT_BACKEND", "FRAMEOS_IT_EMAIL", "FRAMEOS_IT_PASSWORD",
        "FRAMEOS_IT_CLOUD", "FRAMEOS_IT_CLOUD_EMAIL", "FRAMEOS_IT_CLOUD_PASSWORD", "FRAMEOS_IT_CLOUD_LIVE",
        "FRAMEOS_IT_CLOUD_SCHEME",
    )
    planes.forEach { inputs.property(it, providers.environmentVariable(it).orElse("")) }
    if (providers.environmentVariable("FRAMEOS_IT_BACKEND").isPresent || providers.environmentVariable("FRAMEOS_IT_CLOUD").isPresent) {
        outputs.upToDateWhen { false }
    }
    testLogging {
        events("failed", "skipped")
        exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL
    }
}
