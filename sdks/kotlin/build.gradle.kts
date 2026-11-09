import org.gradle.api.tasks.testing.logging.TestExceptionFormat
import org.jetbrains.kotlin.gradle.dsl.JvmTarget
import org.jetbrains.kotlin.gradle.tasks.KotlinCompile

plugins {
    // The same Kotlin as an Android app that includes this build is likely to use. Exact versions only (README).
    kotlin("jvm") version "2.4.21"
    `java-library`
}

group = "dev.prefbase"
version = "0.1.0"

// Java 8 bytecode and the Java 8 API, so the library runs on Android API 24 and later. The Android-only limits (no
// java.nio.file, java.time or java.util.Base64) are checked by ApiLevelTest.
java {
    sourceCompatibility = JavaVersion.VERSION_1_8
    targetCompatibility = JavaVersion.VERSION_1_8
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_1_8)
        allWarningsAsErrors.set(true)
    }
}

// The library compiles against the Java 8 API. The tests may use the JDK they run on (one shows a java.net.http transport).
tasks.named<KotlinCompile>("compileKotlin") {
    compilerOptions.freeCompilerArgs.add("-Xjdk-release=1.8")
}

dependencies {
    // Android ships org.json in the platform, so the library only compiles against it. A JVM app adds org.json itself.
    compileOnly("org.json:json:20260814")
    testImplementation("org.json:json:20260814")
    testImplementation("junit:junit:4.13.2")
}

tasks.test {
    useJUnit()
    // The JDK's HttpURLConnection refuses PATCH. The SDK then sets the method by reflection, which JDK 16 and later
    // allow only with this flag (README, "On the JVM"). Android's HttpURLConnection sends PATCH by itself.
    jvmArgs("--add-opens=java.base/java.net=ALL-UNNAMED")
    // The golden contract files of the server, replayed by GoldenReplayTest.
    systemProperty("prefbase.contractDir", layout.projectDirectory.dir("../../server/test/fixtures/contract").asFile.absolutePath)
    systemProperty("prefbase.sourceDir", layout.projectDirectory.dir("src/main").asFile.absolutePath)
    testLogging {
        events("failed")
        exceptionFormat = TestExceptionFormat.FULL
    }
}
