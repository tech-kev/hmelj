import groovy.json.JsonSlurper

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
    alias(libs.plugins.ksp)
    alias(libs.plugins.room)
}

// Die App trägt die Version des Servers, wie Android/app/build.gradle: aus 1.7.0 wird
// der Versionscode 10700. Gepflegt wird sie nur in package.json.
val packageJson = providers.fileContents(rootProject.layout.projectDirectory.file("../package.json")).asText.get()
val hmeljVersion = (JsonSlurper().parseText(packageJson) as Map<*, *>)["version"] as String
val hmeljVersionCode = hmeljVersion.split('.', '-').take(3).fold(0) { sum, n -> sum * 100 + n.toInt() }

// Fester Schlüssel nur aus der Umgebung (GitHub-Secrets), dieselben Namen wie in Android/.
val devKeystore: String? = providers.environmentVariable("DEV_KEYSTORE_FILE").orNull?.takeIf { it.isNotBlank() }

android {
    namespace = "com.hmelj.app"
    compileSdk {
        version = release(37) { minorApiLevel = 2 }
    }

    defaultConfig {
        applicationId = "com.hmelj.app"
        minSdk = 34
        targetSdk = 37
        versionCode = hmeljVersionCode
        versionName = hmeljVersion
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        // Handy und Emulator. Die übrigen Prozessortypen hat kein Gerät ab Android 14.
        ndk { abiFilters += listOf("arm64-v8a", "x86_64") }
        resValue("string", "app_name", "hmelj")
    }

    signingConfigs {
        if (devKeystore != null) {
            create("dev") {
                storeFile = file(devKeystore)
                storePassword = System.getenv("DEV_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("DEV_KEY_ALIAS")
                keyPassword = System.getenv("DEV_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        debug {
            applicationIdSuffix = ".debug"
            versionNameSuffix = "-debug"
            resValue("string", "app_name", "hmelj Test")
            // Ohne Secrets gilt der Debug-Schlüssel des Rechners.
            if (devKeystore != null) signingConfig = signingConfigs.getByName("dev")
        }
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            // Ohne Secrets bleibt die Release-APK unsigniert: Eine mit fremdem Schlüssel
            // ließe sich einmal installieren und nie mehr aktualisieren.
            if (devKeystore != null) signingConfig = signingConfigs.getByName("dev")
        }
        // Wie Release, aber mit erzeugten Mails und messbar. Nur für scripts/messen.sh.
        create("messung") {
            initWith(getByName("release"))
            matchingFallbacks += "release"
            applicationIdSuffix = ".messung"
            versionNameSuffix = "-messung"
            resValue("string", "app_name", "hmelj Messung")
            signingConfig = signingConfigs.getByName("debug")
        }
    }

    sourceSets {
        // Beispieldaten gibt es nur in der Test- und der Messversion.
        for (name in listOf("debug", "messung")) {
            getByName(name).kotlin.directories.add("src/beispiel/kotlin")
            getByName(name).assets.directories.add("src/beispiel/assets")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
        buildConfig = true
        resValues = true
    }

    testOptions {
        unitTests {
            isIncludeAndroidResources = true
        }
    }
}

room {
    schemaDirectory("$projectDir/schemas")
}

// Tests laufen auf dem Rechner: Dort braucht SQLite die Bibliothek für Linux statt für Android.
configurations.matching { it.name.endsWith("UnitTestRuntimeClasspath") }.configureEach {
    resolutionStrategy.dependencySubstitution {
        substitute(module("androidx.sqlite:sqlite-bundled"))
            .using(module(libs.sqlite.bundled.jvm.get().toString()))
    }
}

dependencies {
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.lifecycle.runtime.compose)
    implementation(libs.androidx.lifecycle.viewmodel.compose)
    implementation(libs.androidx.lifecycle.process)
    implementation(libs.androidx.navigation.compose)
    implementation(libs.androidx.work.runtime)
    implementation(libs.androidx.browser)
    implementation(libs.androidx.webkit)
    implementation(libs.androidx.profileinstaller)

    implementation(platform(libs.compose.bom))
    implementation(libs.compose.ui)
    implementation(libs.compose.material3)

    implementation(libs.room.runtime)
    ksp(libs.room.compiler)
    implementation(libs.sqlite.bundled)
    implementation(libs.paging.runtime)
    implementation(libs.paging.compose)

    implementation(libs.okhttp)
    implementation(libs.okhttp.coroutines)
    implementation(libs.kotlinx.serialization.json)
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.jsoup)

    testImplementation(libs.junit)
    testImplementation(libs.robolectric)
    testImplementation(libs.androidx.test.core)
    testImplementation(libs.kotlinx.coroutines.test)
    testImplementation(libs.okhttp.mockwebserver)

    androidTestImplementation(libs.androidx.test.core)
    androidTestImplementation(libs.androidx.test.runner)
    androidTestImplementation(libs.androidx.test.junit)
    androidTestImplementation(libs.okhttp.mockwebserver)
}
