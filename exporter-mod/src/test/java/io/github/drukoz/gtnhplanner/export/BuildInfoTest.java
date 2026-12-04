package io.github.drukoz.gtnhplanner.export;

import static org.junit.jupiter.api.Assertions.assertEquals;

import org.junit.jupiter.api.Test;

/**
 * {@link BuildInfo#gtVersion()} reads the resource the build writes into the jar. The fixture in
 * {@code src/test/resources} stands for it: in the development tree and in tests it comes from there, and on a jar
 * build it comes from {@code build/generated/gtnhplanner/resources} (addon.gradle).
 */
class BuildInfoTest {

    @Test
    void readsGtVersionFromTheBuildInfoResource() {
        assertEquals("5.09.54.999", BuildInfo.gtVersion());
    }
}
