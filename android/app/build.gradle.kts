import groovy.json.JsonSlurper

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.compose)
}

// The FrameOS release the app is built beside (versions.json "frameos",
// without the build's "+sha"), and a code that grows with it: the Android
// frame's rule (android-frame/app-version.sh), so every release installs over
// the one before.
val frameosVersion = providers.fileContents(rootProject.layout.projectDirectory.file("../versions.json")).asText.map {
    (JsonSlurper().parseText(it) as Map<*, *>)["frameos"].toString().substringBefore('+')
}.get()
val APP_LINK_HOST = "cloud.frameos.net"

val (year, month, number) = Regex("""(\d{4})\.(\d{1,2})\.(\d{1,3})""").matchEntire(frameosVersion)?.destructured
    ?: error("versions.json has no frameos version yyyy.mm.n: $frameosVersion")

android {
    namespace = "net.frameos.app"
    // Compose asks for it; what the app opts in to is targetSdk, below.
    compileSdk { version = release(37) { minorApiLevel = 2 } }

    defaultConfig {
        // The iOS app's bundle id. The Android frame is another app,
        // net.frameos.frame ("FrameOS Frame", android-frame/).
        applicationId = "net.frameos.app"
        minSdk = 26
        targetSdk = 36
        versionName = frameosVersion
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        versionCode = year.toInt() * 100_000 + month.toInt() * 1_000 + number.toInt()

        // The cloud whose App Link the web sign-in comes back through
        // (docs/android-app.md "Signing in"): the manifest's filter and the
        // code that asks for it read this one name.
        manifestPlaceholders["appLinkHost"] = APP_LINK_HOST
        buildConfigField("String", "APP_LINK_HOST", "\"$APP_LINK_HOST\"")
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
        }
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    // The app speaks English, like the workspace: the libraries' other
    // languages would be half-translated screens.
    androidResources { localeFilters += "en" }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    lint {
        warningsAsErrors = true
        // New releases of a library, the SDK or Gradle come out every week:
        // moving to one is a change of its own, never what turns a pull
        // request red. targetSdk 37 waits for the local network permission it
        // asks for (docs/android-app.md "What differs from iOS").
        disable += setOf("GradleDependency", "NewerVersionAvailable", "AndroidGradlePluginVersion", "OldTargetApi")
    }
}

kotlin {
    compilerOptions {
        allWarningsAsErrors = true
    }
}

dependencies {
    implementation(project(":kit"))
    implementation(platform(libs.compose.bom))
    implementation(libs.compose.material3)
    implementation(libs.compose.ui)
    implementation(libs.compose.ui.tooling.preview)
    implementation(libs.activity.compose)
    implementation(libs.core.ktx)
    implementation(libs.browser)
    implementation(libs.lifecycle.viewmodel.compose)
    implementation(libs.lifecycle.viewmodel.navigation3)
    implementation(libs.navigation3.runtime)
    implementation(libs.navigation3.ui)
    implementation(libs.coroutines.android)
    debugImplementation(libs.compose.ui.tooling)

    testImplementation(libs.kotlin.test.junit)
    testImplementation(libs.coroutines.test)
    testImplementation(libs.okhttp.mockwebserver)

    debugImplementation(libs.compose.ui.test.manifest)
    androidTestImplementation(platform(libs.compose.bom))
    androidTestImplementation(libs.compose.ui.test.junit4)
    androidTestImplementation(libs.test.runner)
    androidTestImplementation(libs.test.junit)
    androidTestImplementation(libs.okhttp.mockwebserver)
}

// CI's build job fetches the device tests' runner (AGP's Unified Test
// Platform) so that the Gradle cache the device jobs restore holds it:
// fetched by each device job, Maven Central answered it 429 (2026-12-15).
tasks.register("fetchTestRunner") {
    val runner = files(configurations.named("unified-test-platform-gradle-work-action"))
    inputs.files(runner)
    doLast { println("The device tests' runner: ${runner.files.size} files") }
}
