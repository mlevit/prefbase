// The Prefbase Kotlin SDK: a build of its own, with no wrapper. It is tested with Gradle 9.8.2 (README, "Develop").
// An app includes it with includeBuild, so this file keeps its own repositories: Maven Central only.
pluginManagement {
    repositories {
        mavenCentral()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        mavenCentral()
    }
}

rootProject.name = "prefbase"
